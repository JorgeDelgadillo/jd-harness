//! CLI backends own the conversation. Only a new user message crosses the bridge.
use super::*;
use jd_contracts::Session;
use process::Process;

mod antigravity;
mod claude;
mod codex;
mod process;

pub(super) async fn status(agent: AgentBackend) -> Value {
    process::status(agent).await
}

pub(super) struct CliTurn {
    session: Session,
    storage: Arc<Mutex<Storage>>,
    events: mpsc::UnboundedSender<CoreEvent>,
    pending: PendingPermissions,
    cancel: CancellationToken,
    id: String,
    text: String,
    usage: Option<Usage>,
    cost: Option<f64>,
    calls: HashMap<String, ToolCallInfo>,
    model: String,
}

impl CliTurn {
    pub fn new(engine: &CoreEngine, session: Session, cancel: CancellationToken) -> Self {
        Self {
            storage: engine.storage.clone(),
            events: engine.event_tx.clone(),
            pending: engine.pending_permissions.clone(),
            cancel,
            id: Uuid::new_v4().to_string(),
            text: String::new(),
            usage: None,
            cost: None,
            calls: HashMap::new(),
            model: session
                .cli_model
                .clone()
                .unwrap_or_else(|| "default".into()),
            session,
        }
    }
    fn db(&self) -> std::sync::MutexGuard<'_, Storage> {
        self.storage.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn emit(&self, event: &str, params: Value) {
        let _ = self.events.send(CoreEvent::new(event, params));
    }
    fn save_remote(&self, remote: &str) -> Result<(), String> {
        if remote.is_empty() || remote.starts_with('-') {
            return Err("Invalid remote session".into());
        }
        self.db()
            .set_cli_session_id(&self.session.id, remote)
            .map_err(|e| e.to_string())
    }
    fn delta(&mut self, delta: &str, reasoning: bool) {
        if delta.is_empty() {
            return;
        }
        if !reasoning {
            self.text.push_str(delta);
        }
        self.emit(
            if reasoning {
                "message.reasoning.delta"
            } else {
                "message.delta"
            },
            json!({"sessionId":self.session.id,"messageId":self.id,"delta":delta}),
        );
    }
    fn tool(&mut self, id: &str, name: &str, input: Value) {
        if id.is_empty() {
            return;
        }
        let call = ToolCallInfo {
            call_id: id.into(),
            session_id: self.session.id.clone(),
            name: name.into(),
            input,
            state: ToolCallState::Running,
            result: None,
            is_error: false,
            duration_ms: None,
            detail: None,
        };
        self.emit("toolcall.updated", json!({"call":call}));
        self.calls.insert(id.to_owned(), call);
    }
    fn finish_tool(&mut self, id: &str, result: &str, failed: bool) {
        if let Some(mut call) = self.calls.remove(id) {
            call.state = if failed {
                ToolCallState::Failed
            } else {
                ToolCallState::Done
            };
            call.is_error = failed;
            call.result = Some(result.chars().take(12000).collect());
            self.emit("toolcall.updated", json!({"call":call}));
        }
    }
    // CLI approval policies remain in force. Never turn a native auto-approval
    // setting into elevated CLI permissions or a persistent CLI rule.
    async fn approve(&self, call_id: &str, name: &str, input: Value) -> bool {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(request_id.clone(), tx);
        let _ = self.db().increment_session_metric(
            &self.session.id,
            "permission_prompts",
            &CoreEngine::now_iso(),
        );
        self.emit(
            "permission.requested",
            json!({"request":PermissionRequest{
                request_id:request_id.clone(),session_id:self.session.id.clone(),
                call:PermissionCall{call_id:call_id.into(),name:name.into(),input}
            }}),
        );
        let decision = tokio::select! {
            biased;
            _=self.cancel.cancelled()=>PermissionEffect::Deny,
            result=rx=>result.map(|r|r.0).unwrap_or(PermissionEffect::Deny)
        };
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&request_id);
        if decision != PermissionEffect::Allow {
            let _ = self.db().increment_session_metric(
                &self.session.id,
                "permission_denials",
                &CoreEngine::now_iso(),
            );
        }
        self.emit(
            "permission.resolved",
            json!({"requestId":request_id,"decision":decision}),
        );
        decision == PermissionEffect::Allow
    }

    async fn execute(&mut self, prompt: &str, path: &Path) -> Result<(), String> {
        let agent = self.session.backend;
        let remote = self
            .db()
            .cli_session_id(&self.session.id)
            .map_err(|e| e.to_string())?;
        let mut cli = Process::start(path, agent, Some(&self.session), remote.as_deref())?;
        let init = tokio::time::timeout(Duration::from_secs(30), cli.initialize(agent))
            .await
            .map_err(|_| "Agent initialization timed out")??;
        match agent {
            AgentBackend::Antigravity => self.antigravity(&mut cli, remote, prompt, &init).await,
            AgentBackend::Codex => self.codex(&mut cli, remote, prompt).await,
            AgentBackend::Claude => self.claude(&mut cli, remote, prompt).await,
            _ => unreachable!(),
        }?;
        cli.finish().await;
        Ok(())
    }
    pub async fn run(mut self, prompt: String, path: PathBuf) {
        let cancel = self.cancel.clone();
        let result = tokio::select! {
            biased;
            result=self.execute(&prompt,&path)=>result,
            _=cancel.cancelled()=>Ok(())
        };
        for id in self.calls.keys().cloned().collect::<Vec<_>>() {
            self.finish_tool(&id, "Agent stopped", true);
        }
        if let Err(err) = result
            && !cancel.is_cancelled()
        {
            let msg = format!(
                "{}: {}",
                self.session.backend.as_str(),
                err.chars().take(1500).collect::<String>()
            );
            self.emit("log", json!({"level":"error","message":msg}));
            self.text.push_str(&format!("\n{msg}"));
        }
        if self.text.is_empty() && cancel.is_cancelled() && self.usage.is_none() {
            return;
        }
        let now = CoreEngine::now_iso();
        let msg = Message {
            id: self.id.clone(),
            session_id: self.session.id.clone(),
            role: Role::Assistant,
            content: vec![ContentBlock::Text {
                text: self.text.trim_start_matches('\n').to_owned(),
            }],
            created_at: now.clone(),
            usage: self.usage.clone(),
        };
        let mut db = self.db();
        if let Err(err) = db.append_message(&msg) {
            self.emit("log", json!({"level":"error","message":err.to_string()}));
            return;
        }
        if let Some(u) = &self.usage {
            let result = db.append_usage(
                &self.session.id,
                self.session.backend.as_str(),
                &self.model,
                u.input_tokens,
                u.output_tokens,
                self.cost,
                self.cost.map(|_| 0.0),
                &now,
            );
            match result.and_then(|_| db.get_session_usage(&self.session.id)) {
                Ok(usage) => self.emit(
                    "usage.updated",
                    json!({"sessionId":self.session.id,"usage":usage}),
                ),
                Err(e) => self.emit("log", json!({"level":"error","message":e.to_string()})),
            }
        }
        self.emit(
            "message.completed",
            json!({"sessionId":self.session.id,"message":msg}),
        );
    }
}

pub(super) fn binary(agent: AgentBackend) -> Option<PathBuf> {
    process::binary(agent)
}
