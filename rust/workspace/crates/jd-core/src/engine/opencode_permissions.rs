//! Route external requests through the same one-shot channels as native tools.
use super::*;
use jd_opencode::PermissionReply;

pub(super) struct OpenCodePermissions {
    pending: PendingPermissions,
    mode: PermissionMode,
    // OpenCode request id -> local UI id, scoped to this turn.
    requests: HashMap<String, String>,
    sid: String,
    storage: Arc<Mutex<Storage>>,
    events: mpsc::UnboundedSender<CoreEvent>,
}

impl OpenCodePermissions {
    pub fn new(engine: &CoreEngine, sid: String, mode: PermissionMode) -> Self {
        Self {
            pending: engine.pending_permissions.clone(),
            mode,
            requests: HashMap::new(),
            sid,
            storage: engine.storage.clone(),
            events: engine.event_tx.clone(),
        }
    }

    fn metric(&self, name: &str) {
        let db = self.storage.lock().unwrap_or_else(|e| e.into_inner());
        let _ = db.increment_session_metric(&self.sid, name, &CoreEngine::now_iso());
    }

    pub fn ask(
        &mut self,
        call: PermissionCall,
    ) -> Option<impl Future<Output = (String, PermissionReply)> + use<>> {
        let external = call.call_id.clone();
        if self.requests.contains_key(&external) {
            return None;
        }
        let local = Uuid::new_v4().to_string();
        self.requests.insert(external.clone(), local.clone());
        let (tx, rx) = oneshot::channel();
        if self.mode == PermissionMode::Auto {
            let _ = tx.send((PermissionEffect::Allow, false));
        } else {
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(local.clone(), tx);
            self.metric("permission_prompts");
            let _ = self.events.send(CoreEvent::new("permission.requested", json!({
                "request": PermissionRequest {request_id:local, session_id:self.sid.clone(), call}
            })));
        }
        Some(async move {
            let reply = match rx.await {
                Ok((PermissionEffect::Allow, true)) => PermissionReply::Always,
                Ok((PermissionEffect::Allow, false)) => PermissionReply::Once,
                _ => PermissionReply::Reject,
            };
            (external, reply)
        })
    }

    pub fn contains(&self, external: &str) -> bool {
        self.requests.contains_key(external)
    }

    pub fn resolve(&mut self, external: &str, reply: PermissionReply) {
        let Some(local) = self.requests.remove(external) else {
            return;
        };
        if self.mode == PermissionMode::Auto {
            return;
        }
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&local);
        let decision = if reply == PermissionReply::Reject {
            self.metric("permission_denials");
            PermissionEffect::Deny
        } else {
            PermissionEffect::Allow
        };
        let _ = self.events.send(CoreEvent::new(
            "permission.resolved",
            json!({
                "requestId":local,"decision":decision
            }),
        ));
    }

    pub fn close(&mut self) -> Vec<String> {
        let ids: Vec<_> = self.requests.keys().cloned().collect();
        for id in &ids {
            self.resolve(id, PermissionReply::Reject);
        }
        ids
    }
}
