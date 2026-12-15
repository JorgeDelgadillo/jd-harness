//! Core agent engine & JSON-Lines RPC dispatcher.
//! Direct Rust port of `packages/core/src/{engine,dispatch,native-runner,protocol}.ts`.

#![forbid(unsafe_code)]

use crate::tools;
use chrono::Utc;
use jd_contracts::{
    AgentBackend, BtwHandoffMode, BtwMessage, BtwMode, CORE_VERSION, ContentBlock, CoreEvent,
    CoreResponse, McpServerConfig, Message, PermissionMode, Role, TaskState, ToolCallInfo,
    ToolCallState,
};
use jd_mcp::McpHost;
use jd_opencode::OpenCodeHost;
use jd_providers::{
    AnthropicProvider, FakeProvider, GoogleProvider, LlmProvider, OpenAiCompatibleProvider,
    ProviderMessage, StreamEvent, StreamRequest,
};
use jd_storage::Storage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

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

pub struct CoreEngine {
    pub home_dir: PathBuf,
    pub default_workdir: String,
    pub storage: Arc<Mutex<Storage>>,
    pub config: CoreConfig,
    pub mcp: McpHost,
    pub opencode: OpenCodeHost,
    pub event_tx: mpsc::UnboundedSender<CoreEvent>,
    active_turns: Arc<Mutex<HashMap<String, CancellationToken>>>,
    override_provider: Option<Arc<dyn LlmProvider>>,
    shell_rpc: Option<ShellRpc>,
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
            config,
            mcp: McpHost::new(),
            opencode: OpenCodeHost::default(),
            event_tx,
            active_turns: Arc::new(Mutex::new(HashMap::new())),
            override_provider: None,
            shell_rpc: None,
        })
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Storage> {
        self.storage.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn with_provider(mut self, provider: Arc<dyn LlmProvider>) -> Self {
        self.override_provider = Some(provider);
        self
    }

    pub fn with_shell_rpc(mut self, shell_rpc: ShellRpc) -> Self {
        self.shell_rpc = Some(shell_rpc);
        self
    }

    async fn resolve_api_key(&self) -> (String, &'static str, bool) {
        if self.override_provider.is_some() {
            return (String::new(), "", false);
        }
        let (_, _, secret_key, requires_api_key) = Self::provider_meta(&self.config.provider);
        if !requires_api_key {
            return (String::new(), secret_key, false);
        }
        if let Some(rpc) = &self.shell_rpc
            && let Some(val) = rpc.get_secret(secret_key).await
        {
            return (val, secret_key, true);
        }
        let env_name = match self.config.provider.as_str() {
            "anthropic" => "ANTHROPIC_API_KEY",
            "openai" => "OPENAI_API_KEY",
            "openrouter" => "OPENROUTER_API_KEY",
            "google" => "GEMINI_API_KEY",
            _ => "JD_API_KEY",
        };
        let env_val = std::env::var(env_name).unwrap_or_default();
        (env_val, secret_key, true)
    }

    fn save_config(&self) {
        let cfg_path = self.home_dir.join("config.json");
        if let Ok(text) = serde_json::to_string_pretty(&self.config) {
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
        match self.config.provider.as_str() {
            "openrouter" => Arc::new(OpenAiCompatibleProvider::openrouter()),
            "openai" => Arc::new(OpenAiCompatibleProvider::openai()),
            "ollama" => Arc::new(OpenAiCompatibleProvider::ollama()),
            "google" => Arc::new(GoogleProvider::default()),
            "fake" => Arc::new(FakeProvider::default()),
            _ => Arc::new(AnthropicProvider::default()),
        }
    }

    pub async fn dispatch(&mut self, id: &str, method: &str, params: Value) -> CoreResponse {
        match self.handle(method, params).await {
            Ok(result) => CoreResponse::ok(id, result),
            Err((code, msg)) => CoreResponse::err(id, code, msg),
        }
    }

    async fn handle(
        &mut self,
        method: &str,
        params: Value,
    ) -> Result<Value, (&'static str, String)> {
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
                let sess = self
                    .db()
                    .create_session(
                        &id,
                        project_id,
                        workdir,
                        title,
                        Some(self.config.agent_backend),
                        &now,
                    )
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

            // ---- Messaging & Turns ----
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
                    content: vec![ContentBlock::Text { text: content }],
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

                let (api_key, secret_key, requires_api_key) = self.resolve_api_key().await;
                if requires_api_key && api_key.is_empty() {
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

                let cancel = CancellationToken::new();
                self.active_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(sid.clone(), cancel.clone());

                let provider = self.active_provider();
                let provider_name = self.config.provider.clone();
                let model_name = self.config.model.clone();
                let storage = Arc::clone(&self.storage);
                let active_turns = Arc::clone(&self.active_turns);
                let event_tx = self.event_tx.clone();
                let workdir = session.workdir.clone();

                let tool_schemas = tools::native_tool_schemas();
                let tool_names: Vec<&str> = tool_schemas.iter().map(|t| t.name.as_str()).collect();
                let system_prompt = format!(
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

                // Run the streaming + multi-step tool loop in the background so
                // `message.send` returns immediately and the UI / `turn.abort` stay responsive.
                tokio::spawn(async move {
                    let emit = |event: &str, params: Value| {
                        let _ = event_tx.send(CoreEvent::new(event, params));
                    };

                    const MAX_STEPS: usize = 16;
                    for _step in 0..MAX_STEPS {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let history = {
                            let db = storage.lock().unwrap_or_else(|e| e.into_inner());
                            db.list_messages(&sid).unwrap_or_default()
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
                            system: system_prompt.clone(),
                            messages: provider_msgs,
                            tools: tool_schemas.clone(),
                            max_tokens: 4096,
                        };

                        let prov = Arc::clone(&provider);
                        let cancel_step = cancel.clone();
                        let stream_task =
                            tokio::spawn(async move { prov.stream(req, stx, cancel_step).await });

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
                                        json!({ "sessionId": sid, "messageId": assistant_id, "delta": d }),
                                    );
                                }
                                StreamEvent::ToolCall {
                                    call_id,
                                    name,
                                    input,
                                } => {
                                    tool_calls.push((call_id, name, input));
                                }
                                StreamEvent::Done { usage } => {
                                    final_usage = Some(usage);
                                }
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
                            acc_text = format!("Error from {provider_name} ({model_name}): {err}");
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

                        let done_at = Self::now_iso();
                        let assistant_msg = Message {
                            id: assistant_id,
                            session_id: sid.clone(),
                            role: Role::Assistant,
                            content: blocks,
                            created_at: done_at.clone(),
                            usage: final_usage.clone(),
                        };
                        {
                            let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
                            let _ = db.append_message(&assistant_msg);
                            if let Some(u) = final_usage {
                                let _ = db.append_usage(
                                    &sid,
                                    &provider_name,
                                    &model_name,
                                    u.input_tokens,
                                    u.output_tokens,
                                    None,
                                    None,
                                    &done_at,
                                );
                            }
                        }
                        emit(
                            "message.completed",
                            json!({ "sessionId": sid, "message": assistant_msg }),
                        );

                        if tool_calls.is_empty() || cancel.is_cancelled() {
                            break;
                        }

                        let mut result_blocks: Vec<ContentBlock> =
                            Vec::with_capacity(tool_calls.len());
                        for (call_id, name, input) in tool_calls {
                            let running_info = ToolCallInfo {
                                call_id: call_id.clone(),
                                session_id: sid.clone(),
                                name: name.clone(),
                                input: input.clone(),
                                state: ToolCallState::Running,
                                result: None,
                                is_error: false,
                                duration_ms: None,
                                detail: None,
                            };
                            emit("toolcall.updated", json!({ "call": running_info }));

                            let started = std::time::Instant::now();
                            let res = tools::execute_native_tool(&workdir, &name, &input).await;
                            let elapsed_ms = started.elapsed().as_millis() as u64;
                            let bounded: String = res.content.chars().take(32_000).collect();

                            let finished_info = ToolCallInfo {
                                call_id: call_id.clone(),
                                session_id: sid.clone(),
                                name: name.clone(),
                                input: input.clone(),
                                state: if res.is_error {
                                    ToolCallState::Failed
                                } else {
                                    ToolCallState::Done
                                },
                                result: Some(bounded.clone()),
                                is_error: res.is_error,
                                duration_ms: Some(elapsed_ms),
                                detail: None,
                            };
                            emit("toolcall.updated", json!({ "call": finished_info }));

                            result_blocks.push(ContentBlock::ToolResult {
                                call_id,
                                content: bounded,
                                is_error: res.is_error,
                            });
                        }

                        let tool_msg = Message {
                            id: Uuid::new_v4().to_string(),
                            session_id: sid.clone(),
                            role: Role::User,
                            content: result_blocks,
                            created_at: Self::now_iso(),
                            usage: None,
                        };
                        {
                            let mut db = storage.lock().unwrap_or_else(|e| e.into_inner());
                            let _ = db.append_message(&tool_msg);
                        }
                        emit(
                            "message.completed",
                            json!({ "sessionId": sid, "message": tool_msg }),
                        );
                    }

                    active_turns
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&sid);
                    emit("turn.completed", json!({ "sessionId": sid }));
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
                let _ = self.db().increment_session_metric(sid, "aborts", &now);
                self.emit("turn.aborted", json!({ "sessionId": sid }));
                Ok(json!({ "ok": true }))
            }
            "permission.respond" => Ok(json!({ "ok": true })),

            // ---- Config & Models ----
            "config.get" => {
                let (pid, _, secret_key, requires_api_key) =
                    Self::provider_meta(&self.config.provider);
                Ok(json!({
                    "provider": pid,
                    "model": self.config.model,
                    "version": CORE_VERSION,
                    "secretKey": secret_key,
                    "requiresApiKey": requires_api_key,
                    "permissionMode": self.config.permission_mode,
                    "agentBackend": self.config.agent_backend,
                    "opencodeModel": self.config.opencode_model,
                }))
            }
            "config.setModel" => {
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "model is required".into()))?
                    .to_owned();
                self.config.model = model.clone();
                self.save_config();
                Ok(json!({ "ok": true, "model": model }))
            }
            "config.setProvider" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .ok_or(("invalid_params", "provider is required".into()))?;
                let (pid, default_model, secret_key, requires_api_key) =
                    Self::provider_meta(provider);
                self.config.provider = pid.to_owned();
                self.config.model = default_model.to_owned();
                self.save_config();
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
                self.config.permission_mode = mode;
                self.save_config();
                Ok(json!({ "ok": true, "mode": mode }))
            }
            "config.setBackend" => {
                let backend: AgentBackend =
                    serde_json::from_value(params.get("backend").cloned().unwrap_or(Value::Null))
                        .map_err(|e| ("invalid_params", e.to_string()))?;
                self.config.agent_backend = backend;
                self.save_config();
                Ok(json!({ "ok": true, "backend": backend }))
            }
            "config.setOpenCodeModel" => {
                let model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                self.config.opencode_model = model.clone();
                self.save_config();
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
                let status = self.opencode.refresh(dir).await;
                self.emit("opencode.status", json!({ "status": status }));
                Ok(json!({ "status": status }))
            }
            "opencode.restart" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .or(Some(self.default_workdir.as_str()));
                let status = self.opencode.restart(dir).await;
                self.emit("opencode.status", json!({ "status": status }));
                Ok(json!({ "status": status }))
            }
            "opencode.models" => {
                let dir = params
                    .get("directory")
                    .and_then(Value::as_str)
                    .or(Some(self.default_workdir.as_str()));
                let models = self.opencode.list_models(dir).await.unwrap_or_default();
                Ok(json!({ "models": models }))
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
            "mcp.servers.list" => Ok(json!({ "servers": self.mcp.list_statuses() })),
            "mcp.tools.list" => {
                let server = params.get("server").and_then(Value::as_str);
                Ok(json!({ "tools": self.mcp.list_tools(server) }))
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
                self.config.mcp_servers.insert(name.clone(), config.clone());
                self.save_config();
                let status = self
                    .mcp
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
                self.mcp.remove_server(name);
                self.config.mcp_servers.remove(name);
                self.save_config();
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
                let active = self
                    .db()
                    .get_session_skills(sid)
                    .map_err(|e| ("storage_error", e.to_string()))?;
                Ok(json!({ "skills": [], "activeSkillIds": active }))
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
                Ok(json!({ "thread": thread, "messages": messages, "turnActive": false }))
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
