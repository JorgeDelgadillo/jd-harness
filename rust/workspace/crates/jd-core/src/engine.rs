//! Core agent engine & JSON-Lines RPC dispatcher.
//! Complete Rust port of `packages/core/src/{engine,dispatch,native-runner,opencode-runner,protocol}.ts`.

#![forbid(unsafe_code)]

use crate::{permissions, skills, tools};
use chrono::Utc;
use jd_contracts::{
    AgentBackend, BtwHandoffMode, BtwMessage, BtwMode, CORE_VERSION, ContentBlock, CoreEvent,
    CoreResponse, McpServerConfig, Message, PermissionCall, PermissionEffect, PermissionMode,
    PermissionRequest, Role, TaskState, ToolCallInfo, ToolCallState, ToolResult, TurnStatusInfo,
    Usage,
};
use jd_mcp::McpHost;
use jd_opencode::{OpenCodeEvent, OpenCodeHost};
use jd_providers::{
    AnthropicProvider, FakeProvider, GoogleProvider, LlmProvider, OpenAiCompatibleProvider,
    ProviderMessage, StreamEvent, StreamRequest, ToolSchema,
};
use jd_storage::Storage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const ARTIFACT_SPILLOVER_CHARS: usize = 12_000;
const READ_ONLY_BTW_TOOLS: &[&str] = &["read_file", "grep", "glob", "read_artifact"];

/// Reverse-RPC channel from `jd-core` back to the Tauri shell (e.g. `secrets.get`).
#[derive(Clone)]
pub struct ShellRpc {
    out_tx: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    next_id: Arc<AtomicU64>,
}

impl ShellRpc {
    pub fn new(
        out_tx: mpsc::UnboundedSender<String>,
        pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    ) -> Self {
        Self {
            out_tx,
            pending,
            next_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn get_secret(&self, key: &str) -> Option<String> {
        if key.is_empty() {
            return None;
        }
        let id = format!("core-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), tx);

        let req = json!({
            "kind": "request",
            "id": id,
            "method": "secrets.get",
            "params": { "key": key },
        });
        if let Ok(line) = serde_json::to_string(&req)
            && self.out_tx.send(line).is_ok()
            && let Ok(Ok(val)) = tokio::time::timeout(Duration::from_secs(3), rx).await
        {
            return val.as_str().map(str::to_owned).filter(|s| !s.is_empty());
        }
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreConfig {
    pub provider: String,
    pub model: String,
    pub permission_mode: PermissionMode,
    pub agent_backend: AgentBackend,
    pub opencode_model: String,
    #[serde(default)]
    pub mcp_servers: HashMap<String, McpServerConfig>,
}

impl Default for CoreConfig {
    fn default() -> Self {
        Self {
            provider: "anthropic".into(),
            model: "claude-sonnet-5-5".into(),
            permission_mode: PermissionMode::Ask,
            agent_backend: AgentBackend::Native,
            opencode_model: String::new(),
            mcp_servers: HashMap::new(),
        }
    }
}

type PendingPermissions = Arc<Mutex<HashMap<String, oneshot::Sender<(PermissionEffect, bool)>>>>;

/// Direct in-process secret lookup callback (used when `jd-core` is embedded
/// inside the Tauri shell so keychain reads skip stdio reverse-RPC).
pub type SecretLookup = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct CoreEngine {
    pub home_dir: PathBuf,
    pub default_workdir: String,
    pub storage: Arc<Mutex<Storage>>,
    pub config: RwLock<CoreConfig>,
    pub mcp: Arc<AsyncMutex<McpHost>>,
    pub opencode: Arc<AsyncMutex<OpenCodeHost>>,
    pub event_tx: mpsc::UnboundedSender<CoreEvent>,
    active_turns: Arc<Mutex<HashMap<String, CancellationToken>>>,
    active_btw_turns: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pending_permissions: PendingPermissions,
    override_provider: Option<Arc<dyn LlmProvider>>,
    shell_rpc: Option<ShellRpc>,
    secret_lookup: Option<SecretLookup>,
}

impl CoreEngine {
    pub fn open(
        home_dir: PathBuf,
        default_workdir: String,
        event_tx: mpsc::UnboundedSender<CoreEvent>,
    ) -> Result<Self, String> {
        fs::create_dir_all(&home_dir).map_err(|e| e.to_string())?;
        let db_path = home_dir.join("jd-harness.db");
        let storage =
            Storage::open(db_path.to_str().unwrap_or(":memory:")).map_err(|e| e.to_string())?;
        let cfg_path = home_dir.join("config.json");
        let config = fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|s| serde_json::from_str::<CoreConfig>(&s).ok())
            .unwrap_or_default();

        Ok(Self {
            home_dir,
            default_workdir,
            storage: Arc::new(Mutex::new(storage)),
            config: RwLock::new(config),
            mcp: Arc::new(AsyncMutex::new(McpHost::new())),
            opencode: Arc::new(AsyncMutex::new(OpenCodeHost::default())),
            event_tx,
            active_turns: Arc::new(Mutex::new(HashMap::new())),
            active_btw_turns: Arc::new(Mutex::new(HashMap::new())),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            override_provider: None,
            shell_rpc: None,
            secret_lookup: None,
        })
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Storage> {
        self.storage.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn config_snapshot(&self) -> CoreConfig {
        self.config
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn update_config(&self, mutate: impl FnOnce(&mut CoreConfig)) {
        let snapshot = {
            let mut guard = self.config.write().unwrap_or_else(|e| e.into_inner());
            mutate(&mut guard);
            guard.clone()
        };
        self.save_config_snapshot(&snapshot);
    }

    pub fn with_provider(mut self, provider: Arc<dyn LlmProvider>) -> Self {
        self.override_provider = Some(provider);
        self
    }

    pub fn with_shell_rpc(mut self, shell_rpc: ShellRpc) -> Self {
        self.shell_rpc = Some(shell_rpc);
        self
    }

    pub fn with_secret_lookup(mut self, lookup: SecretLookup) -> Self {
        self.secret_lookup = Some(lookup);
        self
    }

    /// Gracefully cancel active turns and terminate child processes (OpenCode,
    /// stdio MCP servers). Call before exiting or restarting an embedded engine.
    pub async fn shutdown(&self) {
        {
            let mut turns = self.active_turns.lock().unwrap_or_else(|e| e.into_inner());
            for (_, tok) in turns.drain() {
                tok.cancel();
            }
        }
        {
            let mut btw = self
                .active_btw_turns
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (_, tok) in btw.drain() {
                tok.cancel();
            }
        }
        {
            let mut perms = self
                .pending_permissions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (_, tx) in perms.drain() {
                let _ = tx.send((PermissionEffect::Deny, false));
            }
        }
        self.opencode.lock().await.shutdown();
        self.mcp.lock().await.shutdown();
    }

    /// Reconnect any MCP servers persisted in `config.json` on startup.
    pub async fn start_configured_mcp_servers(&self) {
        let servers = self.config_snapshot().mcp_servers;
        for (name, cfg) in servers {
            let res = self.mcp.lock().await.add_server(name, cfg).await;
            if let Ok(status) = res {
                self.emit("mcp.status", json!({ "status": status }));
            }
        }
    }

    async fn resolve_api_key(&self) -> (String, &'static str, bool) {
        if self.override_provider.is_some() {
            return (String::new(), "", false);
        }
        let provider_id = self.config_snapshot().provider;
        let (_, _, secret_key, requires_api_key) = Self::provider_meta(&provider_id);
        if !requires_api_key {
            return (String::new(), secret_key, false);
        }
        if let Some(lookup) = &self.secret_lookup
            && let Some(val) = lookup(secret_key)
            && !val.is_empty()
        {
            return (val, secret_key, true);
        }
        if let Some(rpc) = &self.shell_rpc
            && let Some(val) = rpc.get_secret(secret_key).await
        {
            return (val, secret_key, true);
        }
        let env_name = match provider_id.as_str() {
            "anthropic" => "ANTHROPIC_API_KEY",
            "openai" => "OPENAI_API_KEY",
            "openrouter" => "OPENROUTER_API_KEY",
            "google" => "GEMINI_API_KEY",
            _ => "JD_API_KEY",
        };
        let env_val = std::env::var(env_name).unwrap_or_default();
        (env_val, secret_key, true)
    }

    fn save_config_snapshot(&self, cfg: &CoreConfig) {
        let cfg_path = self.home_dir.join("config.json");
        if let Ok(text) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(cfg_path, text);
        }
    }

    fn emit(&self, event: &str, params: Value) {
        let _ = self.event_tx.send(CoreEvent::new(event, params));
    }

    fn now_iso() -> String {
        Utc::now().to_rfc3339()
    }

    fn provider_meta(id: &str) -> (&'static str, &'static str, &'static str, bool) {
        match id {
            "openrouter" => (
                "openrouter",
                "anthropic/claude-sonnet-5.5",
                "openrouter_api_key",
                true,
            ),
            "openai" => ("openai", "gpt-5", "openai_api_key", true),
            "google" => ("google", "gemini-2.5-pro", "google_api_key", true),
            "ollama" => ("ollama", "llama3.3", "", false),
            "fake" => ("fake", "fake-model", "", false),
            _ => ("anthropic", "claude-sonnet-5-5", "anthropic_api_key", true),
        }
    }

    fn active_provider(&self) -> Arc<dyn LlmProvider> {
        if let Some(p) = &self.override_provider {
            return Arc::clone(p);
        }
        match self.config_snapshot().provider.as_str() {
            "openrouter" => Arc::new(OpenAiCompatibleProvider::openrouter()),
            "openai" => Arc::new(OpenAiCompatibleProvider::openai()),
            "ollama" => Arc::new(OpenAiCompatibleProvider::ollama()),
            "google" => Arc::new(GoogleProvider::default()),
            "fake" => Arc::new(FakeProvider::default()),
            _ => Arc::new(AnthropicProvider::default()),
        }
    }

    pub async fn dispatch(&self, id: &str, method: &str, params: Value) -> CoreResponse {
        match self.handle(method, params).await {
            Ok(result) => CoreResponse::ok(id, result),
            Err((code, msg)) => CoreResponse::err(id, code, msg),
        }
    }

    #[allow(clippy::too_many_lines)]
    async fn handle(&self, method: &str, params: Value) -> Result<Value, (&'static str, String)> {
        let now = Self::now_iso();
        match method {
            // ---- Projects ----
            "project.list" => {
                let projects = self
                    .db()
                    .list_projects()
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "projects": projects }))
            }
            "project.create" => {
                let workdir = params
                    .get("workdir")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "workdir is required".into()))?;
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(workdir);
                let id = Uuid::new_v4().to_string();
                let proj = self
                    .db()
                    .create_project(&id, name, workdir, &now)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit("project.created", json!({ "project": proj }));
                serde_json::to_value(proj).map_err(|e| ("internal_error", e.to_string()))
            }
            "project.delete" => {
                let pid = params
                    .get("projectId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "projectId is required".into()))?;
                self.db()
                    .delete_project(pid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit("project.deleted", json!({ "projectId": pid }));
                Ok(json!({ "ok": true }))
            }

            // ---- Sessions ----
            "session.create" => {
                let id = Uuid::new_v4().to_string();
                let project_id = params.get("projectId").and_then(Value::as_str);
                let workdir =
                    params
                        .get("workdir")
                        .and_then(Value::as_str)
                        .or(if project_id.is_none() {
                            Some(self.default_workdir.as_str())
                        } else {
                            None
                        });
                let title = params.get("title").and_then(Value::as_str);
                let backend = self.config_snapshot().agent_backend;
                let sess = self
                    .db()
                    .create_session(&id, project_id, workdir, title, Some(backend), &now)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit("session.created", json!({ "session": sess }));
                serde_json::to_value(sess).map_err(|e| ("internal_error", e.to_string()))
            }
            "session.list" => {
                let sessions = self
                    .db()
                    .list_sessions()
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "sessions": sessions }))
            }
            "session.open" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let messages = self
                    .db()
                    .list_messages(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let usage = self
                    .db()
                    .get_session_usage(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "messages": messages, "usage": usage }))
            }
            "session.delete" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                self.db()
                    .delete_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "session.branch" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let up_to_msg = params.get("messageId").and_then(Value::as_str);
                let orig = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                let msgs = self
                    .db()
                    .list_messages(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let new_id = Uuid::new_v4().to_string();
                let branch_title = if orig.title.is_empty() {
                    "Branched session".to_owned()
                } else {
                    format!("{} (branch)", orig.title)
                };
                let branched = self
                    .db()
                    .create_session(
                        &new_id,
                        Some(&orig.project_id),
                        None,
                        Some(&branch_title),
                        Some(orig.backend),
                        &now,
                    )
                    .map_err(|e| ("storage_error", e.to_string()))?;
                for m in msgs {
                    let stop = up_to_msg == Some(m.id.as_str());
                    let cloned = Message {
                        id: Uuid::new_v4().to_string(),
                        session_id: branched.id.clone(),
                        role: m.role,
                        content: m.content,
                        created_at: m.created_at,
                        usage: m.usage,
                    };
                    self.db()
                        .append_message(&cloned)
                        .map_err(|e| ("storage_error", e.to_string()))?;
                    if stop {
                        break;
                    }
                }
                self.emit("session.created", json!({ "session": branched }));
                Ok(json!({ "session": branched }))
            }
            "session.search" => {
                let query = params.get("query").and_then(Value::as_str).unwrap_or("");
                let hits = self
                    .db()
                    .search_messages(query, 50)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "hits": hits }))
            }
            "session.setBackend" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let backend: AgentBackend =
                    serde_json::from_value(params.get("backend").cloned().unwrap_or(Value::Null))
                        .map_err(|e| ("invalid_params", e.to_string()))?;
                self.db()
                    .set_session_backend(sid, backend)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let session = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                self.emit("session.updated", json!({ "session": session }));
                Ok(json!({ "session": session }))
            }
            "session.setOpenCodeModel" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "model is required".into()))?
                    .to_owned();
                self.update_config(|c| c.opencode_model = model.clone());
                let oc_sid = self.db().get_opencode_session_id(sid).ok().flatten();
                if let Some(oc_sid) = oc_sid {
                    let mut oc = self.opencode.lock().await;
                    let _ = oc.switch_model(&oc_sid, &model).await;
                }
                Ok(json!({ "ok": true, "model": model }))
            }

            // ---- Messaging & Turns (Native + OpenCode) ----
            "message.send" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?
                    .to_owned();
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "content is required".into()))?
                    .to_owned();
                let session = self
                    .db()
                    .get_session(&sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;

                let user_msg = Message {
                    id: Uuid::new_v4().to_string(),
                    session_id: sid.clone(),
                    role: Role::User,
                    content: vec![ContentBlock::Text {
                        text: content.clone(),
                    }],
                    created_at: now.clone(),
                    usage: None,
                };
                self.db()
                    .append_message(&user_msg)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "message.completed",
                    json!({ "sessionId": sid, "message": user_msg }),
                );
                self.emit("turn.started", json!({ "sessionId": sid }));

                let cancel = CancellationToken::new();
                self.active_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(sid.clone(), cancel.clone());

                // Route to OpenCode backend when session.backend == Opencode.
                if session.backend == AgentBackend::Opencode {
                    let opencode = Arc::clone(&self.opencode);
                    let storage = Arc::clone(&self.storage);
                    let active_turns = Arc::clone(&self.active_turns);
                    let event_tx = self.event_tx.clone();
                    let workdir = session.workdir.clone();
                    let title = session.title.clone();
                    let cfg_oc_model = self.config_snapshot().opencode_model;
                    let oc_model = if cfg_oc_model.is_empty() {
                        None
                    } else {
                        Some(cfg_oc_model)
                    };

                    tokio::spawn(async move {
                        run_opencode_turn(
                            opencode,
                            storage,
                            active_turns,
                            event_tx,
                            sid,
                            workdir,
                            title,
                            oc_model,
                            content,
                            cancel,
                        )
                        .await;
                    });
                    return Ok(json!({ "ok": true }));
                }

                // Native backend: resolve API key first.
                let (api_key, secret_key, requires_api_key) = self.resolve_api_key().await;
                if requires_api_key && api_key.is_empty() {
                    self.active_turns
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&sid);
                    self.emit("secrets.missing", json!({ "key": secret_key }));
                    let msg_text = format!(
                        "Missing API key ({secret_key}). Set it in Settings or export the environment variable."
                    );
                    self.emit("log", json!({ "level": "error", "message": msg_text }));
                    let err_msg = Message {
                        id: Uuid::new_v4().to_string(),
                        session_id: sid.clone(),
                        role: Role::Assistant,
                        content: vec![ContentBlock::Text { text: msg_text }],
                        created_at: Self::now_iso(),
                        usage: None,
                    };
                    let _ = self.db().append_message(&err_msg);
                    self.emit(
                        "message.completed",
                        json!({ "sessionId": sid, "message": err_msg }),
                    );
                    self.emit("turn.completed", json!({ "sessionId": sid }));
                    return Ok(json!({ "ok": true }));
                }

                let provider = self.active_provider();
                let cfg = self.config_snapshot();
                let provider_name = cfg.provider;
                let model_name = cfg.model;
                let permission_mode = cfg.permission_mode;
                let storage = Arc::clone(&self.storage);
                let mcp = Arc::clone(&self.mcp);
                let active_turns = Arc::clone(&self.active_turns);
                let pending_perms = Arc::clone(&self.pending_permissions);
                let event_tx = self.event_tx.clone();
                let workdir = session.workdir.clone();

                // Build tool schemas: native tools + session-enabled MCP tools.
                let mut tool_schemas = tools::native_tool_schemas();
                let session_mcp = self.db().get_session_mcp_servers(&sid).unwrap_or_default();
                if !session_mcp.is_empty() {
                    let mcp_guard = self.mcp.lock().await;
                    for entry in &session_mcp {
                        for dt in mcp_guard.list_discovered_tools(Some(&entry.server)) {
                            let allowed = entry
                                .tools
                                .as_ref()
                                .is_none_or(|list| list.contains(&dt.info.name));
                            if allowed {
                                tool_schemas.push(ToolSchema {
                                    name: dt.info.prefixed_name,
                                    description: dt.info.description,
                                    input_schema: dt.input_schema,
                                });
                            }
                        }
                    }
                }

                // Append active skills & structured task state to system prompt.
                let active_skill_ids = self.db().get_session_skills(&sid).unwrap_or_default();
                let mut extra_sections: Vec<String> = Vec::new();
                for skill_id in active_skill_ids {
                    if let Some(loaded) = skills::load_skill_document(&workdir, &skill_id) {
                        extra_sections.push(skills::format_active_skill_block(&loaded));
                    }
                }
                let tool_names: Vec<&str> = tool_schemas.iter().map(|t| t.name.as_str()).collect();
                let mut system_prompt = format!(
                    "You are jd-harness, a personal AI coding and assistant agent.\n\n\
                    Workspace directory: {}\n\
                    Current date: {}\n\n\
                    Rules:\n\
                    - Inspect files with tools before making claims about them; never guess file contents.\n\
                    - Make minimal, focused edits.\n\
                    - After using tools, briefly report what you did.\n\
                    - Available tools: {}.",
                    workdir,
                    &now[..now.len().min(10)],
                    tool_names.join(", ")
                );
                if !extra_sections.is_empty() {
                    system_prompt.push_str("\n\n");
                    system_prompt.push_str(&extra_sections.join("\n\n"));
                }

                tokio::spawn(async move {
                    run_native_turn(NativeTurnArgs {
                        sid,
                        workdir,
                        api_key,
                        provider,
                        provider_name,
                        model_name,
                        permission_mode,
                        system_prompt,
                        tool_schemas,
                        storage,
                        mcp,
                        active_turns,
                        pending_perms,
                        event_tx,
                        cancel,
                    })
                    .await;
                });

                Ok(json!({ "ok": true }))
            }
            "turn.abort" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                if let Some(tok) = self
                    .active_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(sid)
                {
                    tok.cancel();
                }
                let oc_sid = self.db().get_opencode_session_id(sid).ok().flatten();
                if let Some(oc_sid) = oc_sid {
                    let mut oc = self.opencode.lock().await;
                    let _ = oc.interrupt(&oc_sid).await;
                }
                let _ = self.db().increment_session_metric(sid, "aborts", &now);
                self.emit("turn.aborted", json!({ "sessionId": sid }));
                Ok(json!({ "ok": true }))
            }
            "permission.respond" => {
                let request_id = params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "requestId is required".into()))?;
                let decision = match params.get("decision").and_then(Value::as_str) {
                    Some("allow") => PermissionEffect::Allow,
                    _ => PermissionEffect::Deny,
                };
                let remember = params
                    .get("remember")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(tx) = self
                    .pending_permissions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(request_id)
                {
                    let _ = tx.send((decision, remember));
                }
                Ok(json!({ "ok": true }))
            }

            // ---- Config & Models ----
            "config.get" => {
                let cfg = self.config_snapshot();
                let (pid, _, secret_key, requires_api_key) = Self::provider_meta(&cfg.provider);
                Ok(json!({
                    "provider": pid,
                    "model": cfg.model,
                    "version": CORE_VERSION,
                    "secretKey": secret_key,
                    "requiresApiKey": requires_api_key,
                    "permissionMode": cfg.permission_mode,
                    "agentBackend": cfg.agent_backend,
                    "opencodeModel": cfg.opencode_model,
                }))
            }
            "config.setModel" => {
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "model is required".into()))?
                    .to_owned();
                self.update_config(|c| c.model = model.clone());
                Ok(json!({ "ok": true, "model": model }))
            }
            "config.setProvider" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "provider is required".into()))?;
                let (pid, default_model, secret_key, requires_api_key) =
                    Self::provider_meta(provider);
                self.update_config(|c| {
                    c.provider = pid.to_owned();
                    c.model = default_model.to_owned();
                });
                Ok(json!({
                    "ok": true,
                    "provider": pid,
                    "model": default_model,
                    "secretKey": secret_key,
                    "requiresApiKey": requires_api_key,
                }))
            }
            "config.setPermissionMode" => {
                let mode: PermissionMode =
                    serde_json::from_value(params.get("mode").cloned().unwrap_or(Value::Null))
                        .map_err(|e| ("invalid_params", e.to_string()))?;
                self.update_config(|c| c.permission_mode = mode);
                Ok(json!({ "ok": true, "mode": mode }))
            }
            "config.setBackend" => {
                let backend: AgentBackend =
                    serde_json::from_value(params.get("backend").cloned().unwrap_or(Value::Null))
                        .map_err(|e| ("invalid_params", e.to_string()))?;
                self.update_config(|c| c.agent_backend = backend);
                Ok(json!({ "ok": true, "backend": backend }))
            }
            "config.setOpenCodeModel" => {
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                self.update_config(|c| c.opencode_model = model.clone());
                Ok(json!({ "ok": true, "model": model }))
            }
            "models.list" => {
                let (api_key, _, _) = self.resolve_api_key().await;
                let models = self
                    .active_provider()
                    .list_models(&api_key)
                    .await
                    .unwrap_or_default();
                Ok(json!({ "models": models }))
            }

            // ---- OpenCode ----
            "opencode.status" => {
                let status = self
                    .opencode
                    .lock()
                    .await
                    .status(Some(self.default_workdir.as_str()))
                    .await;
                self.emit("opencode.status", json!({ "status": status }));
                Ok(json!({ "status": status }))
            }
            "opencode.refresh" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .or(Some(self.default_workdir.as_str()));
                let status = self.opencode.lock().await.refresh(dir).await;
                self.emit("opencode.status", json!({ "status": status }));
                Ok(json!({ "status": status }))
            }
            "opencode.restart" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .or(Some(self.default_workdir.as_str()));
                let status = self.opencode.lock().await.restart(dir).await;
                self.emit("opencode.status", json!({ "status": status }));
                Ok(json!({ "status": status }))
            }
            "opencode.models" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .or(Some(self.default_workdir.as_str()));
                let models = self
                    .opencode
                    .lock()
                    .await
                    .list_models(dir)
                    .await
                    .unwrap_or_default();
                Ok(json!({ "models": models }))
            }
            "opencode.account.activate" => {
                let cid = params
                    .get("credentialId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "credentialId is required".into()))?;
                self.opencode
                    .lock()
                    .await
                    .activate_account(cid)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "opencode.account.remove" => {
                let cid = params
                    .get("credentialId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "credentialId is required".into()))?;
                self.opencode
                    .lock()
                    .await
                    .remove_account(cid)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "opencode.login.start" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .unwrap_or(self.default_workdir.as_str());
                let attempt = self
                    .opencode
                    .lock()
                    .await
                    .start_login(dir)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "attempt": attempt }))
            }
            "opencode.login.status" => {
                let attempt_id = params
                    .get("attemptId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "attemptId is required".into()))?;
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .unwrap_or(self.default_workdir.as_str());
                let state = self
                    .opencode
                    .lock()
                    .await
                    .login_status(attempt_id, dir)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "state": state }))
            }
            "opencode.login.complete" => {
                let attempt_id = params
                    .get("attemptId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "attemptId is required".into()))?;
                let code = params.get("code").and_then(Value::as_str);
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .unwrap_or(self.default_workdir.as_str());
                self.opencode
                    .lock()
                    .await
                    .complete_login(attempt_id, code, dir)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
            "opencode.login.cancel" => {
                let attempt_id = params
                    .get("attemptId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "attemptId is required".into()))?;
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .unwrap_or(self.default_workdir.as_str());
                self.opencode
                    .lock()
                    .await
                    .cancel_login(attempt_id, dir)
                    .await
                    .map_err(|e| ("opencode_error", e.to_string()))?;
                Ok(json!({ "ok": true }))
            }

            // ---- Usage & Metrics ----
            "usage.get" => {
                let sid = params.get("sessionId").and_then(Value::as_str);
                let sessions = self
                    .db()
                    .get_usage_breakdown(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "sessions": sessions }))
            }
            "session.metrics.get" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let metrics = self
                    .db()
                    .get_session_metrics(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "metrics": metrics }))
            }

            // ---- Files & Git ----
            "files.list" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let sess = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                let entries = tools::list_workspace_files(
                    &sess.workdir,
                    params.get("path").and_then(Value::as_str),
                )
                .map_err(|e| ("io_error", e))?;
                Ok(json!({ "entries": entries }))
            }
            "files.read" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let path = params
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "path is required".into()))?;
                let sess = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                let content =
                    tools::read_workspace_file(&sess.workdir, path).map_err(|e| ("io_error", e))?;
                serde_json::to_value(content).map_err(|e| ("internal_error", e.to_string()))
            }
            "git.status" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let sess = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                let status = tools::git_status(&sess.workdir).await;
                Ok(json!({ "status": status }))
            }
            "git.diff" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let path = params.get("path").and_then(Value::as_str).unwrap_or("");
                let staged = params
                    .get("staged")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let sess = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown session".into()))?;
                let diff = tools::git_diff(&sess.workdir, path, staged).await;
                serde_json::to_value(diff).map_err(|e| ("internal_error", e.to_string()))
            }

            // ---- MCP ----
            "mcp.servers.list" => {
                let servers = self.mcp.lock().await.list_statuses();
                Ok(json!({ "servers": servers }))
            }
            "mcp.tools.list" => {
                let server = params.get("server").and_then(Value::as_str);
                let tools = self.mcp.lock().await.list_tools(server);
                Ok(json!({ "tools": tools }))
            }
            "mcp.server.add" => {
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "name is required".into()))?
                    .to_owned();
                let config: McpServerConfig =
                    serde_json::from_value(params.get("config").cloned().unwrap_or(Value::Null))
                        .map_err(|e| ("invalid_params", e.to_string()))?;
                self.update_config(|c| {
                    c.mcp_servers.insert(name.clone(), config.clone());
                });
                let status = self
                    .mcp
                    .lock()
                    .await
                    .add_server(name, config)
                    .await
                    .map_err(|e| ("mcp_error", e.to_string()))?;
                self.emit("mcp.status", json!({ "status": status }));
                Ok(json!({ "ok": true }))
            }
            "mcp.server.remove" => {
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "name is required".into()))?;
                self.mcp.lock().await.remove_server(name);
                self.update_config(|c| {
                    c.mcp_servers.remove(name);
                });
                Ok(json!({ "ok": true }))
            }
            "mcp.server.restart" | "mcp.server.authorize" => {
                let name = params
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "name is required".into()))?;
                let status = self
                    .mcp
                    .lock()
                    .await
                    .restart_server(name)
                    .await
                    .map_err(|e| ("mcp_error", e.to_string()))?;
                self.emit("mcp.status", json!({ "status": status }));
                Ok(json!({ "ok": true }))
            }
            "mcp.elicitation.respond" => {
                let request_id = params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.emit(
                    "mcp.elicitation.resolved",
                    json!({ "requestId": request_id }),
                );
                Ok(json!({ "ok": true }))
            }
            "session.mcp.get" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let servers = self
                    .db()
                    .get_session_mcp_servers(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "servers": servers }))
            }
            "session.mcp.set" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let server = params
                    .get("server")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "server is required".into()))?;
                let enabled = params
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let tools: Option<Vec<String>> = params
                    .get("tools")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                let servers = self
                    .db()
                    .set_session_mcp_server(sid, server, enabled, tools.as_deref())
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "session.mcp.updated",
                    json!({ "sessionId": sid, "servers": servers }),
                );
                Ok(json!({ "servers": servers }))
            }

            // ---- Skills ----
            "skills.list" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let workdir = self
                    .db()
                    .get_session(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .map(|s| s.workdir)
                    .unwrap_or_else(|| self.default_workdir.clone());
                let found = skills::discover_skills(&workdir);
                let active = self
                    .db()
                    .get_session_skills(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "skills": found, "activeSkillIds": active }))
            }
            "session.skills.set" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let skill_id = params
                    .get("skillId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "skillId is required".into()))?;
                let active = params
                    .get("active")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let active_ids = self
                    .db()
                    .set_session_skill(sid, skill_id, active)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "session.skills.updated",
                    json!({ "sessionId": sid, "activeSkillIds": active_ids }),
                );
                Ok(json!({ "activeSkillIds": active_ids }))
            }

            // ---- Continuity: Task State & Artifacts ----
            "session.taskState.get" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let state = self
                    .db()
                    .get_task_state(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "taskState": state }))
            }
            "session.taskState.set" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let mut state: TaskState = serde_json::from_value(
                    params
                        .get("taskState")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                )
                .map_err(|e| ("invalid_params", e.to_string()))?;
                state.updated_at = now;
                self.db()
                    .set_task_state(sid, &state)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "session.taskState.updated",
                    json!({ "sessionId": sid, "taskState": state }),
                );
                Ok(json!({ "taskState": state }))
            }
            "session.artifacts.list" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let artifacts = self
                    .db()
                    .list_artifacts(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "artifacts": artifacts }))
            }
            "session.artifact.read" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let aid = params
                    .get("artifactId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "artifactId is required".into()))?;
                let found = self
                    .db()
                    .get_artifact_content(sid, aid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", format!("No artifact with id {aid}")))?;
                let slice = tools::slice_artifact(
                    &found.r#ref,
                    &found.content,
                    params
                        .get("offset")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize),
                    params
                        .get("limit")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize),
                    params.get("query").and_then(Value::as_str),
                );
                serde_json::to_value(slice).map_err(|e| ("internal_error", e.to_string()))
            }

            // ---- BTW Side Conversations ----
            "btw.list" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let threads = self
                    .db()
                    .list_btw_threads(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "threads": threads }))
            }
            "btw.create" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let mode: BtwMode = serde_json::from_value(
                    params
                        .get("mode")
                        .cloned()
                        .unwrap_or_else(|| json!("aside")),
                )
                .map_err(|e| ("invalid_params", e.to_string()))?;
                let title = params.get("title").and_then(Value::as_str).unwrap_or("");
                let id = Uuid::new_v4().to_string();
                let thread = self
                    .db()
                    .create_btw_thread(&id, sid, mode, title, &now)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit("btw.created", json!({ "thread": thread }));
                serde_json::to_value(thread).map_err(|e| ("internal_error", e.to_string()))
            }
            "btw.open" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?;
                let thread = self
                    .db()
                    .get_btw_thread(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown BTW thread".into()))?;
                let messages = self
                    .db()
                    .list_btw_messages(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let active = self
                    .active_btw_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(tid);
                Ok(json!({ "thread": thread, "messages": messages, "turnActive": active }))
            }
            "btw.send" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?
                    .to_owned();
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "content is required".into()))?
                    .to_owned();
                let thread = self
                    .db()
                    .get_btw_thread(&tid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown BTW thread".into()))?;
                let session = self
                    .db()
                    .get_session(&thread.session_id)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown parent session".into()))?;

                let user_msg = BtwMessage {
                    id: Uuid::new_v4().to_string(),
                    thread_id: tid.clone(),
                    role: Role::User,
                    content: vec![ContentBlock::Text { text: content }],
                    created_at: now.clone(),
                    usage: None,
                };
                self.db()
                    .append_btw_message(&user_msg)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "btw.message.completed",
                    json!({ "sessionId": thread.session_id, "threadId": tid, "message": user_msg }),
                );
                self.emit(
                    "btw.turn.started",
                    json!({ "sessionId": thread.session_id, "threadId": tid }),
                );

                let (api_key, secret_key, requires_api_key) = self.resolve_api_key().await;
                if requires_api_key && api_key.is_empty() {
                    self.emit("secrets.missing", json!({ "key": secret_key }));
                    self.emit(
                        "btw.turn.completed",
                        json!({ "sessionId": thread.session_id, "threadId": tid }),
                    );
                    return Ok(json!({ "ok": true }));
                }

                let cancel = CancellationToken::new();
                self.active_btw_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(tid.clone(), cancel.clone());

                let mut tool_schemas = tools::native_tool_schemas();
                if thread.mode == BtwMode::Ask {
                    tool_schemas.retain(|t| READ_ONLY_BTW_TOOLS.contains(&t.name.as_str()));
                }
                let provider = self.active_provider();
                let model_name = self.config_snapshot().model;
                let storage = Arc::clone(&self.storage);
                let active_btw = Arc::clone(&self.active_btw_turns);
                let event_tx = self.event_tx.clone();
                let workdir = session.workdir.clone();
                let sid = thread.session_id.clone();
                let mode = thread.mode;

                tokio::spawn(async move {
                    run_btw_turn(
                        sid,
                        tid,
                        mode,
                        workdir,
                        api_key,
                        provider,
                        model_name,
                        tool_schemas,
                        storage,
                        active_btw,
                        event_tx,
                        cancel,
                    )
                    .await;
                });

                Ok(json!({ "ok": true }))
            }
            "btw.abort" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?;
                if let Some(tok) = self
                    .active_btw_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(tid)
                {
                    tok.cancel();
                }
                if let Ok(Some(t)) = self.db().get_btw_thread(tid) {
                    self.emit(
                        "btw.turn.aborted",
                        json!({ "sessionId": t.session_id, "threadId": tid }),
                    );
                }
                Ok(json!({ "ok": true }))
            }
            "btw.clear" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?;
                let thread = self
                    .db()
                    .get_btw_thread(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown BTW thread".into()))?;
                self.db()
                    .clear_btw_messages(tid, &now)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.emit(
                    "btw.cleared",
                    json!({ "sessionId": thread.session_id, "threadId": tid }),
                );
                Ok(json!({ "ok": true }))
            }
            "btw.delete" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?;
                let thread = self
                    .db()
                    .get_btw_thread(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                self.db()
                    .delete_btw_thread(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                if let Some(t) = thread {
                    self.emit(
                        "btw.deleted",
                        json!({ "sessionId": t.session_id, "threadId": tid }),
                    );
                }
                Ok(json!({ "ok": true }))
            }
            "btw.handoff" => {
                let tid = params
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "threadId is required".into()))?;
                let mode: BtwHandoffMode = serde_json::from_value(
                    params
                        .get("mode")
                        .cloned()
                        .unwrap_or_else(|| json!("inject")),
                )
                .map_err(|e| ("invalid_params", e.to_string()))?;
                let thread = self
                    .db()
                    .get_btw_thread(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?
                    .ok_or(("not_found", "Unknown BTW thread".into()))?;
                let msgs = self
                    .db()
                    .list_btw_messages(tid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let body = msgs
                    .iter()
                    .map(|m: &BtwMessage| {
                        let role = if m.role == Role::User {
                            "User"
                        } else {
                            "Assistant"
                        };
                        let t: String = m
                            .content
                            .iter()
                            .filter_map(|b| match b {
                                ContentBlock::Text { text } => Some(text.as_str()),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        format!("{role}: {t}")
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                let label = if thread.title.trim().is_empty() {
                    format!("BTW ({})", thread.mode.as_str())
                } else {
                    thread.title.clone()
                };
                let heading = match mode {
                    BtwHandoffMode::Inject => format!("[BTW Full Discussion — {label}]\n\n{body}"),
                    BtwHandoffMode::Summarize => format!("[BTW Summary — {label}]\n\n{body}"),
                };
                let msg = Message {
                    id: Uuid::new_v4().to_string(),
                    session_id: thread.session_id.clone(),
                    role: Role::User,
                    content: vec![ContentBlock::Text { text: heading }],
                    created_at: now,
                    usage: None,
                };
                self.db()
                    .append_message(&msg)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "message": msg }))
            }
            "session.export" => {
                let sid = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "sessionId is required".into()))?;
                let format = params
                    .get("format")
                    .and_then(Value::as_str)
                    .unwrap_or("markdown");
                let msgs = self
                    .db()
                    .list_messages(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                let ext = if format == "json" { "json" } else { "md" };
                let export_path = self.home_dir.join(format!("export-{sid}.{ext}"));
                let content = if format == "json" {
                    serde_json::to_string_pretty(&msgs).unwrap_or_default()
                } else {
                    msgs.iter()
                        .map(|m| format!("## {:?}\n\n{:?}", m.role, m.content))
                        .collect::<Vec<_>>()
                        .join("\n\n")
                };
                fs::write(&export_path, content).map_err(|e| ("io_error", e.to_string()))?;
                Ok(json!({ "path": Path::new(&export_path).to_string_lossy() }))
            }

            _ => Err(("unknown_method", format!("Unknown method: {method}"))),
        }
    }
}

struct NativeTurnArgs {
    sid: String,
    workdir: String,
    api_key: String,
    provider: Arc<dyn LlmProvider>,
    provider_name: String,
    model_name: String,
    permission_mode: PermissionMode,
    system_prompt: String,
    tool_schemas: Vec<ToolSchema>,
    storage: Arc<Mutex<Storage>>,
    mcp: Arc<AsyncMutex<McpHost>>,
    active_turns: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pending_perms: PendingPermissions,
    event_tx: mpsc::UnboundedSender<CoreEvent>,
    cancel: CancellationToken,
}

async fn execute_tool_with_artifacts(
    storage: &Arc<Mutex<Storage>>,
    mcp: &Arc<AsyncMutex<McpHost>>,
    sid: &str,
    workdir: &str,
    name: &str,
    input: &Value,
) -> ToolResult {
    if name == "read_artifact" {
        let aid = input
            .get("artifact_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if aid.is_empty() {
            return ToolResult {
                content: "artifact_id is required".into(),
                is_error: true,
            };
        }
        let found = {
            let db = storage.lock().unwrap_or_else(|e| e.into_inner());
            db.get_artifact_content(sid, aid).ok().flatten()
        };
        let Some(art) = found else {
            return ToolResult {
                content: format!("No artifact with id \"{aid}\" in this session"),
                is_error: true,
            };
        };
        let slice = tools::slice_artifact(
            &art.r#ref,
            &art.content,
            input
                .get("offset")
                .and_then(Value::as_u64)
                .map(|n| n as usize),
            input
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize),
            input.get("query").and_then(Value::as_str),
        );
        return ToolResult {
            content: format!(
                "[artifact id={} tool={} offset={} returned={}/{} chars has_more={}]\n{}",
                slice.id,
                slice.tool_name,
                slice.offset,
                slice.content.len(),
                slice.total_chars,
                slice.has_more,
                slice.content
            ),
            is_error: false,
        };
    }

    let raw = if let Some(rest) = name.strip_prefix("mcp__")
        && let Some((server, tool_name)) = rest.split_once("__")
    {
        let guard = mcp.lock().await;
        match guard.call_tool(server, tool_name, input.clone()).await {
            Ok(r) => r,
            Err(e) => ToolResult {
                content: format!("MCP tool error: {e}"),
                is_error: true,
            },
        }
    } else {
        tools::execute_native_tool(workdir, name, input).await
    };

    if raw.content.chars().count() > ARTIFACT_SPILLOVER_CHARS {
        let preview: String = raw.content.chars().take(1_500).collect();
        let art_id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let saved = {
            let db = storage.lock().unwrap_or_else(|e| e.into_inner());
            db.save_artifact(&art_id, sid, name, &raw.content, &preview, &now)
                .ok()
        };
        if let Some(r) = saved {
            return ToolResult {
                content: format!(
                    "{preview}\n[artifact id={} tool={} total_chars={} total_lines={} — inspect selectively with read_artifact]",
                    r.id, r.tool_name, r.total_chars, r.total_lines
                ),
                is_error: raw.is_error,
            };
        }
    }
    raw
}

async fn run_native_turn(args: NativeTurnArgs) {
    let emit = |event: &str, params: Value| {
        let _ = args.event_tx.send(CoreEvent::new(event, params));
    };

    const MAX_STEPS: usize = 16;
    for _step in 0..MAX_STEPS {
        if args.cancel.is_cancelled() {
            break;
        }
        let history = {
            let db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
            db.list_messages(&args.sid).unwrap_or_default()
        };
        let provider_msgs: Vec<ProviderMessage> = history
            .into_iter()
            .map(|m| ProviderMessage {
                role: m.role,
                content: m.content,
            })
            .collect();

        let (stx, mut srx) = mpsc::channel(64);
        let req = StreamRequest {
            api_key: args.api_key.clone(),
            model: args.model_name.clone(),
            system: args.system_prompt.clone(),
            messages: provider_msgs,
            tools: args.tool_schemas.clone(),
            max_tokens: 4096,
        };

        let prov = Arc::clone(&args.provider);
        let cancel_step = args.cancel.clone();
        let stream_task = tokio::spawn(async move { prov.stream(req, stx, cancel_step).await });

        let assistant_id = Uuid::new_v4().to_string();
        let mut acc_text = String::new();
        let mut tool_calls: Vec<(String, String, Value)> = Vec::new();
        let mut final_usage = None;
        let mut stream_err: Option<String> = None;

        while let Some(ev) = srx.recv().await {
            match ev {
                StreamEvent::TextDelta(d) => {
                    acc_text.push_str(&d);
                    emit(
                        "message.delta",
                        json!({ "sessionId": args.sid, "messageId": assistant_id, "delta": d }),
                    );
                }
                StreamEvent::ToolCall {
                    call_id,
                    name,
                    input,
                } => tool_calls.push((call_id, name, input)),
                StreamEvent::Done { usage } => final_usage = Some(usage),
                StreamEvent::Error(e) => {
                    emit("log", json!({ "level": "error", "message": e }));
                    stream_err = Some(e);
                }
            }
        }

        match stream_task.await {
            Ok(Err(err)) => {
                let msg = err.to_string();
                emit("log", json!({ "level": "error", "message": msg }));
                stream_err = Some(msg);
            }
            Err(join_err) => {
                let msg = format!("Stream task panicked: {join_err}");
                emit("log", json!({ "level": "error", "message": msg }));
                stream_err = Some(msg);
            }
            Ok(Ok(())) => {}
        }

        if acc_text.is_empty()
            && tool_calls.is_empty()
            && let Some(err) = stream_err
        {
            acc_text = format!(
                "Error from {} ({}): {err}",
                args.provider_name, args.model_name
            );
        }

        let mut blocks: Vec<ContentBlock> = Vec::new();
        if !acc_text.is_empty() {
            blocks.push(ContentBlock::Text { text: acc_text });
        }
        for (call_id, name, input) in &tool_calls {
            blocks.push(ContentBlock::ToolCall {
                call_id: call_id.clone(),
                name: name.clone(),
                input: input.clone(),
            });
        }

        let done_at = Utc::now().to_rfc3339();
        let assistant_msg = Message {
            id: assistant_id,
            session_id: args.sid.clone(),
            role: Role::Assistant,
            content: blocks,
            created_at: done_at.clone(),
            usage: final_usage.clone(),
        };
        let updated_usage = {
            let mut db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = db.append_message(&assistant_msg);
            if let Some(u) = final_usage {
                let _ = db.append_usage(
                    &args.sid,
                    &args.provider_name,
                    &args.model_name,
                    u.input_tokens,
                    u.output_tokens,
                    None,
                    None,
                    &done_at,
                );
                db.get_session_usage(&args.sid).ok()
            } else {
                None
            }
        };
        if let Some(usage) = updated_usage {
            emit(
                "usage.updated",
                json!({ "sessionId": args.sid, "usage": usage }),
            );
        }
        emit(
            "message.completed",
            json!({ "sessionId": args.sid, "message": assistant_msg }),
        );

        if tool_calls.is_empty() || args.cancel.is_cancelled() {
            break;
        }

        let mut result_blocks: Vec<ContentBlock> = Vec::with_capacity(tool_calls.len());
        for (call_id, name, input) in tool_calls {
            // Evaluate permissions via PermissionEngine.
            let rules = {
                let db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
                db.list_rules().unwrap_or_default()
            };
            let perm_engine = permissions::PermissionEngine::new(rules);
            let mut decision = perm_engine.decide(&name, &input);
            if decision == PermissionEffect::Ask && args.permission_mode == PermissionMode::Auto {
                decision = PermissionEffect::Allow;
            }

            if decision == PermissionEffect::Ask {
                let req_id = Uuid::new_v4().to_string();
                let (ptx, prx) = oneshot::channel();
                args.pending_perms
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(req_id.clone(), ptx);
                {
                    let db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = db.increment_session_metric(
                        &args.sid,
                        "permission_prompts",
                        &Utc::now().to_rfc3339(),
                    );
                }
                emit(
                    "toolcall.updated",
                    json!({
                        "call": ToolCallInfo {
                            call_id: call_id.clone(),
                            session_id: args.sid.clone(),
                            name: name.clone(),
                            input: input.clone(),
                            state: ToolCallState::Pending,
                            result: None,
                            is_error: false,
                            duration_ms: None,
                            detail: None,
                        }
                    }),
                );
                emit(
                    "permission.requested",
                    json!({
                        "request": PermissionRequest {
                            request_id: req_id.clone(),
                            session_id: args.sid.clone(),
                            call: PermissionCall {
                                call_id: call_id.clone(),
                                name: name.clone(),
                                input: input.clone(),
                            },
                        }
                    }),
                );

                let resolved = tokio::select! {
                    _ = args.cancel.cancelled() => (PermissionEffect::Deny, false),
                    ans = prx => ans.unwrap_or((PermissionEffect::Deny, false)),
                };
                args.pending_perms
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&req_id);
                decision = resolved.0;
                emit(
                    "permission.resolved",
                    json!({ "requestId": req_id, "decision": decision }),
                );
                if resolved.1 {
                    let now = Utc::now().to_rfc3339();
                    let rule = permissions::build_remember_rule(&name, &input, decision, &now);
                    let db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = db.add_rule(&rule, &now);
                }
            }

            if decision == PermissionEffect::Deny {
                {
                    let db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = db.increment_session_metric(
                        &args.sid,
                        "permission_denials",
                        &Utc::now().to_rfc3339(),
                    );
                }
                let denied_text = "Permission denied by user".to_owned();
                emit(
                    "toolcall.updated",
                    json!({
                        "call": ToolCallInfo {
                            call_id: call_id.clone(),
                            session_id: args.sid.clone(),
                            name: name.clone(),
                            input: input.clone(),
                            state: ToolCallState::Denied,
                            result: Some(denied_text.clone()),
                            is_error: true,
                            duration_ms: Some(0),
                            detail: None,
                        }
                    }),
                );
                result_blocks.push(ContentBlock::ToolResult {
                    call_id,
                    content: denied_text,
                    is_error: true,
                });
                continue;
            }

            emit(
                "toolcall.updated",
                json!({
                    "call": ToolCallInfo {
                        call_id: call_id.clone(),
                        session_id: args.sid.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        state: ToolCallState::Running,
                        result: None,
                        is_error: false,
                        duration_ms: None,
                        detail: None,
                    }
                }),
            );

            let started = std::time::Instant::now();
            let res = execute_tool_with_artifacts(
                &args.storage,
                &args.mcp,
                &args.sid,
                &args.workdir,
                &name,
                &input,
            )
            .await;
            let elapsed_ms = started.elapsed().as_millis() as u64;

            emit(
                "toolcall.updated",
                json!({
                    "call": ToolCallInfo {
                        call_id: call_id.clone(),
                        session_id: args.sid.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        state: if res.is_error { ToolCallState::Failed } else { ToolCallState::Done },
                        result: Some(res.content.clone()),
                        is_error: res.is_error,
                        duration_ms: Some(elapsed_ms),
                        detail: None,
                    }
                }),
            );

            result_blocks.push(ContentBlock::ToolResult {
                call_id,
                content: res.content,
                is_error: res.is_error,
            });
        }

        let tool_msg = Message {
            id: Uuid::new_v4().to_string(),
            session_id: args.sid.clone(),
            role: Role::User,
            content: result_blocks,
            created_at: Utc::now().to_rfc3339(),
            usage: None,
        };
        {
            let mut db = args.storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = db.append_message(&tool_msg);
        }
        emit(
            "message.completed",
            json!({ "sessionId": args.sid, "message": tool_msg }),
        );
    }

    args.active_turns
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&args.sid);
    emit("turn.completed", json!({ "sessionId": args.sid }));
}

#[allow(clippy::too_many_arguments)]
async fn run_opencode_turn(
    opencode: Arc<AsyncMutex<OpenCodeHost>>,
    storage: Arc<Mutex<Storage>>,
    active_turns: Arc<Mutex<HashMap<String, CancellationToken>>>,
    event_tx: mpsc::UnboundedSender<CoreEvent>,
    sid: String,
    workdir: String,
    title: String,
    model: Option<String>,
    prompt_text: String,
    cancel: CancellationToken,
) {
    let emit = |event: &str, params: Value| {
        let _ = event_tx.send(CoreEvent::new(event, params));
    };

    let existing_oc = {
        let db = storage.lock().unwrap_or_else(|e| e.into_inner());
        db.get_opencode_session_id(&sid).ok().flatten()
    };

    let setup_res: Result<(String, String, Option<String>), String> = async {
        let mut oc = opencode.lock().await;
        let oc_sid = match existing_oc {
            Some(id) => id,
            None => {
                let created = oc
                    .create_session(&workdir, Some(&title), model.as_deref())
                    .await
                    .map_err(|e| e.to_string())?;
                let db = storage.lock().unwrap_or_else(|e| e.into_inner());
                let _ = db.set_opencode_session_id(&sid, &created);
                created
            }
        };
        if let Some(m) = &model {
            let _ = oc.switch_model(&oc_sid, m).await;
        }
        let (base_url, pw) = oc
            .connection_info()
            .ok_or_else(|| "OpenCode server not connected".to_owned())?;
        Ok((oc_sid, base_url, pw))
    }
    .await;

    let (oc_sid, base_url, pw) = match setup_res {
        Ok(v) => v,
        Err(err) => {
            let err_msg = Message {
                id: Uuid::new_v4().to_string(),
                session_id: sid.clone(),
                role: Role::Assistant,
                content: vec![ContentBlock::Text {
                    text: format!("OpenCode error: {err}"),
                }],
                created_at: Utc::now().to_rfc3339(),
                usage: None,
            };
            {
                let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
                let _ = db.append_message(&err_msg);
            }
            emit(
                "message.completed",
                json!({ "sessionId": sid, "message": err_msg }),
            );
            active_turns
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&sid);
            emit("turn.completed", json!({ "sessionId": sid }));
            return;
        }
    };

    let (tx, mut rx) = mpsc::channel::<OpenCodeEvent>(64);
    let sse_cancel = cancel.clone();
    let sse_sid = oc_sid.clone();
    let sse_task = tokio::spawn(async move {
        let _ = OpenCodeHost::stream_turn_events(base_url, pw, sse_sid, tx, sse_cancel).await;
    });

    // Small yield so SSE subscription connects before prompt fires.
    tokio::time::sleep(Duration::from_millis(80)).await;
    if let Err(err) = opencode
        .lock()
        .await
        .send_prompt(&oc_sid, &prompt_text)
        .await
    {
        cancel.cancel();
        let _ = sse_task.await;
        let err_msg = Message {
            id: Uuid::new_v4().to_string(),
            session_id: sid.clone(),
            role: Role::Assistant,
            content: vec![ContentBlock::Text {
                text: format!("OpenCode prompt error: {err}"),
            }],
            created_at: Utc::now().to_rfc3339(),
            usage: None,
        };
        {
            let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = db.append_message(&err_msg);
        }
        emit(
            "message.completed",
            json!({ "sessionId": sid, "message": err_msg }),
        );
        active_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&sid);
        emit("turn.completed", json!({ "sessionId": sid }));
        return;
    }

    let assistant_id = Uuid::new_v4().to_string();
    let mut acc_text = String::new();
    let mut usage: Option<Usage> = None;
    let mut tool_names: HashMap<String, String> = HashMap::new();

    while let Some(ev) = rx.recv().await {
        match ev {
            OpenCodeEvent::Text { delta, .. } => {
                acc_text.push_str(&delta);
                emit(
                    "message.delta",
                    json!({ "sessionId": sid, "messageId": assistant_id, "delta": delta }),
                );
            }
            OpenCodeEvent::Reasoning { delta, .. } => {
                emit(
                    "message.reasoning.delta",
                    json!({ "sessionId": sid, "messageId": assistant_id, "delta": delta }),
                );
            }
            OpenCodeEvent::Status {
                status,
                message,
                attempt,
                ..
            } => {
                emit(
                    "turn.status",
                    json!({
                        "sessionId": sid,
                        "status": TurnStatusInfo { status, message, attempt }
                    }),
                );
            }
            OpenCodeEvent::ToolStart { call_id, name, .. } => {
                tool_names.insert(call_id.clone(), name.clone());
                emit(
                    "toolcall.updated",
                    json!({
                        "call": ToolCallInfo {
                            call_id,
                            session_id: sid.clone(),
                            name,
                            input: json!({}),
                            state: ToolCallState::Running,
                            result: None,
                            is_error: false,
                            duration_ms: None,
                            detail: None,
                        }
                    }),
                );
            }
            OpenCodeEvent::ToolCall { call_id, input, .. } => {
                let name = tool_names
                    .get(&call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".into());
                emit(
                    "toolcall.updated",
                    json!({
                        "call": ToolCallInfo {
                            call_id,
                            session_id: sid.clone(),
                            name,
                            input,
                            state: ToolCallState::Running,
                            result: None,
                            is_error: false,
                            duration_ms: None,
                            detail: None,
                        }
                    }),
                );
            }
            OpenCodeEvent::ToolResult {
                call_id,
                content,
                is_error,
                ..
            } => {
                let name = tool_names
                    .get(&call_id)
                    .cloned()
                    .unwrap_or_else(|| "tool".into());
                emit(
                    "toolcall.updated",
                    json!({
                        "call": ToolCallInfo {
                            call_id,
                            session_id: sid.clone(),
                            name,
                            input: json!({}),
                            state: if is_error { ToolCallState::Failed } else { ToolCallState::Done },
                            result: Some(content),
                            is_error,
                            duration_ms: None,
                            detail: None,
                        }
                    }),
                );
            }
            OpenCodeEvent::Usage {
                input_tokens,
                output_tokens,
                ..
            } => {
                usage = Some(Usage {
                    input_tokens,
                    output_tokens,
                });
            }
            OpenCodeEvent::Done { error, .. } => {
                if let Some(err) = error
                    && acc_text.is_empty()
                {
                    acc_text = format!("OpenCode error: {err}");
                }
                break;
            }
            OpenCodeEvent::Idle { .. } => break,
            OpenCodeEvent::ReasoningStart { .. } => {}
        }
    }
    let _ = sse_task.await;

    let done_at = Utc::now().to_rfc3339();
    let assistant_msg = Message {
        id: assistant_id,
        session_id: sid.clone(),
        role: Role::Assistant,
        content: vec![ContentBlock::Text { text: acc_text }],
        created_at: done_at.clone(),
        usage: usage.clone(),
    };
    let updated_usage = {
        let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
        let _ = db.append_message(&assistant_msg);
        if let Some(u) = usage {
            let _ = db.append_usage(
                &sid,
                "opencode",
                model.as_deref().unwrap_or("opencode"),
                u.input_tokens,
                u.output_tokens,
                None,
                None,
                &done_at,
            );
            db.get_session_usage(&sid).ok()
        } else {
            None
        }
    };
    if let Some(usage) = updated_usage {
        emit("usage.updated", json!({ "sessionId": sid, "usage": usage }));
    }
    emit(
        "message.completed",
        json!({ "sessionId": sid, "message": assistant_msg }),
    );
    active_turns
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&sid);
    emit("turn.completed", json!({ "sessionId": sid }));
}

#[allow(clippy::too_many_arguments)]
async fn run_btw_turn(
    sid: String,
    tid: String,
    mode: BtwMode,
    workdir: String,
    api_key: String,
    provider: Arc<dyn LlmProvider>,
    model_name: String,
    tool_schemas: Vec<ToolSchema>,
    storage: Arc<Mutex<Storage>>,
    active_btw: Arc<Mutex<HashMap<String, CancellationToken>>>,
    event_tx: mpsc::UnboundedSender<CoreEvent>,
    cancel: CancellationToken,
) {
    let emit = |event: &str, params: Value| {
        let _ = event_tx.send(CoreEvent::new(event, params));
    };

    let system = format!(
        "You are jd-harness running an isolated BTW ({}) side conversation.\nWorking directory: {workdir}\nThis side conversation is isolated from the main session transcript.",
        mode.as_str()
    );

    for _step in 0..8 {
        if cancel.is_cancelled() {
            break;
        }
        let history = {
            let db = storage.lock().unwrap_or_else(|e| e.into_inner());
            db.list_btw_messages(&tid).unwrap_or_default()
        };
        let provider_msgs: Vec<ProviderMessage> = history
            .into_iter()
            .map(|m| ProviderMessage {
                role: m.role,
                content: m.content,
            })
            .collect();

        let (stx, mut srx) = mpsc::channel(64);
        let req = StreamRequest {
            api_key: api_key.clone(),
            model: model_name.clone(),
            system: system.clone(),
            messages: provider_msgs,
            tools: tool_schemas.clone(),
            max_tokens: 4096,
        };
        let prov = Arc::clone(&provider);
        let cancel_step = cancel.clone();
        let stream_task = tokio::spawn(async move { prov.stream(req, stx, cancel_step).await });

        let msg_id = Uuid::new_v4().to_string();
        let mut acc_text = String::new();
        let mut tool_calls: Vec<(String, String, Value)> = Vec::new();
        let mut final_usage = None;

        while let Some(ev) = srx.recv().await {
            match ev {
                StreamEvent::TextDelta(d) => {
                    acc_text.push_str(&d);
                    emit(
                        "btw.message.delta",
                        json!({ "sessionId": sid, "threadId": tid, "messageId": msg_id, "delta": d }),
                    );
                }
                StreamEvent::ToolCall {
                    call_id,
                    name,
                    input,
                } => tool_calls.push((call_id, name, input)),
                StreamEvent::Done { usage } => final_usage = Some(usage),
                StreamEvent::Error(e) => {
                    if acc_text.is_empty() {
                        acc_text = format!("BTW error: {e}");
                    }
                }
            }
        }
        let _ = stream_task.await;

        let mut blocks = Vec::new();
        if !acc_text.is_empty() {
            blocks.push(ContentBlock::Text { text: acc_text });
        }
        for (call_id, name, input) in &tool_calls {
            blocks.push(ContentBlock::ToolCall {
                call_id: call_id.clone(),
                name: name.clone(),
                input: input.clone(),
            });
        }
        let assistant_msg = BtwMessage {
            id: msg_id,
            thread_id: tid.clone(),
            role: Role::Assistant,
            content: blocks,
            created_at: Utc::now().to_rfc3339(),
            usage: final_usage,
        };
        {
            let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = db.append_btw_message(&assistant_msg);
        }
        emit(
            "btw.message.completed",
            json!({ "sessionId": sid, "threadId": tid, "message": assistant_msg }),
        );

        if tool_calls.is_empty() || cancel.is_cancelled() {
            break;
        }

        let mut result_blocks = Vec::new();
        for (call_id, name, input) in tool_calls {
            let res = if mode == BtwMode::Ask && !READ_ONLY_BTW_TOOLS.contains(&name.as_str()) {
                ToolResult {
                    content: format!("Tool '{name}' is disabled in read-only /btw:ask mode"),
                    is_error: true,
                }
            } else {
                tools::execute_native_tool(&workdir, &name, &input).await
            };
            emit(
                "btw.toolcall.updated",
                json!({
                    "sessionId": sid,
                    "threadId": tid,
                    "call": ToolCallInfo {
                        call_id: call_id.clone(),
                        session_id: sid.clone(),
                        name,
                        input,
                        state: if res.is_error { ToolCallState::Failed } else { ToolCallState::Done },
                        result: Some(res.content.clone()),
                        is_error: res.is_error,
                        duration_ms: None,
                        detail: None,
                    }
                }),
            );
            result_blocks.push(ContentBlock::ToolResult {
                call_id,
                content: res.content,
                is_error: res.is_error,
            });
        }

        let tool_msg = BtwMessage {
            id: Uuid::new_v4().to_string(),
            thread_id: tid.clone(),
            role: Role::User,
            content: result_blocks,
            created_at: Utc::now().to_rfc3339(),
            usage: None,
        };
        {
            let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = db.append_btw_message(&tool_msg);
        }
        emit(
            "btw.message.completed",
            json!({ "sessionId": sid, "threadId": tid, "message": tool_msg }),
        );
    }

    active_btw
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&tid);
    emit(
        "btw.turn.completed",
        json!({ "sessionId": sid, "threadId": tid }),
    );
}
