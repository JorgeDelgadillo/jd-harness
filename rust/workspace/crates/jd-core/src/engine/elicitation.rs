//! UI replies bypass the MCP transport lock held by a running tool.
use super::*;

#[derive(Clone, Default)]
pub(super) struct Prompts(Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>);

struct Pending<'a> {
    id: String,
    prompts: &'a Prompts,
    events: &'a mpsc::UnboundedSender<CoreEvent>,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.prompts
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
        let _ = self.events.send(CoreEvent::new(
            "mcp.elicitation.resolved",
            json!({"requestId":self.id}),
        ));
    }
}

impl Prompts {
    pub(super) async fn ask(
        &self,
        events: &mpsc::UnboundedSender<CoreEvent>,
        server: &str,
        params: Value,
    ) -> jd_mcp::Result<Value> {
        let mode = params["mode"].as_str().unwrap_or("form");
        if !matches!(mode, "form" | "url") || !params["message"].is_string() {
            return Err(jd_mcp::McpError::Protocol("Invalid elicitation".into()));
        }
        let (tx, rx) = oneshot::channel();
        let pending = Pending {
            id: Uuid::new_v4().to_string(),
            prompts: self,
            events,
        };
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(pending.id.clone(), tx);
        let request = json!({
            "requestId":pending.id,"server":server,"message":params["message"],"mode":mode,
            "requestedSchema":params["requestedSchema"],"url":params["url"],"elicitationId":params["elicitationId"]
        });
        events
            .send(CoreEvent::new(
                "mcp.elicitation.requested",
                json!({"request":request}),
            ))
            .map_err(|_| jd_mcp::McpError::Protocol("UI disconnected".into()))?;
        rx.await
            .map_err(|_| jd_mcp::McpError::Protocol("Prompt cancelled".into()))
    }

    pub(super) fn respond(&self, params: &Value) -> Result<(), (&'static str, String)> {
        let id = params["requestId"].as_str().unwrap_or_default();
        let action = params["action"].as_str().unwrap_or_default();
        if !matches!(action, "accept" | "decline" | "cancel") {
            return Err(("invalid_params", "Invalid elicitation action".into()));
        }
        let mut answer = json!({"action":action});
        if action == "accept" && params["content"].is_object() {
            answer["content"] = params["content"].clone();
        }
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
            .ok_or(("not_found", "Unknown elicitation request".into()))?
            .send(answer)
            .map_err(|_| ("not_found", "Expired elicitation request".into()))
    }
}
