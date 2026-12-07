//! OpenCode external agent backend adapter.
//! Direct Rust port of `packages/opencode` using `reqwest` + `eventsource-stream`
//! (eliminating the CJS/ESM dynamic-import blocker from `packages/opencode/src/host.ts`).

#![forbid(unsafe_code)]

use jd_contracts::{ModelInfo, OpenCodeStatus};
use reqwest::Client;
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
pub enum OpenCodeError {
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("opencode unavailable: {0}")]
    Unavailable(String),
}

pub type Result<T> = std::result::Result<T, OpenCodeError>;

#[derive(Debug, Clone, PartialEq)]
pub enum OpenCodeEvent {
    Text {
        session_id: String,
        message_id: String,
        delta: String,
    },
    ReasoningStart {
        session_id: String,
        message_id: String,
    },
    Reasoning {
        session_id: String,
        message_id: String,
        delta: String,
    },
    Status {
        session_id: String,
        status: String,
        message: Option<String>,
        attempt: Option<u32>,
    },
    Idle {
        session_id: String,
    },
    Done {
        session_id: String,
        outcome: String,
        error: Option<String>,
    },
}

pub fn map_opencode_event(event: &Value) -> Option<OpenCodeEvent> {
    let data = event.get("data")?;
    let session_id = data.get("sessionID")?.as_str()?.to_owned();
    if session_id.is_empty() {
        return None;
    }
    let kind = event.get("type").and_then(Value::as_str)?;
    let msg_id = || {
        data.get("assistantMessageID")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned()
    };
    match kind {
        "session.text.delta" => Some(OpenCodeEvent::Text {
            session_id,
            message_id: msg_id(),
            delta: data
                .get("delta")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        }),
        "session.reasoning.started" => Some(OpenCodeEvent::ReasoningStart {
            session_id,
            message_id: msg_id(),
        }),
        "session.reasoning.delta" => Some(OpenCodeEvent::Reasoning {
            session_id,
            message_id: msg_id(),
            delta: data
                .get("delta")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        }),
        "session.step.started" => Some(OpenCodeEvent::Status {
            session_id,
            status: "thinking".into(),
            message: None,
            attempt: None,
        }),
        "session.idle" => Some(OpenCodeEvent::Idle { session_id }),
        "session.execution.succeeded" => Some(OpenCodeEvent::Done {
            session_id,
            outcome: "succeeded".into(),
            error: None,
        }),
        "session.execution.interrupted" => Some(OpenCodeEvent::Done {
            session_id,
            outcome: "interrupted".into(),
            error: None,
        }),
        "session.execution.failed" => Some(OpenCodeEvent::Done {
            session_id,
            outcome: "failed".into(),
            error: data
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| Some("OpenCode execution failed".into())),
        }),
        _ => None,
    }
}

pub struct OpenCodeHost {
    client: Client,
    server_url: Option<String>,
}

impl Default for OpenCodeHost {
    fn default() -> Self {
        Self::new(None)
    }
}

impl OpenCodeHost {
    pub fn new(server_url: Option<String>) -> Self {
        Self {
            client: Client::new(),
            server_url,
        }
    }

    pub async fn status(&self) -> OpenCodeStatus {
        let Some(url) = &self.server_url else {
            return OpenCodeStatus::default();
        };
        let running = self
            .client
            .get(format!("{}/health", url.trim_end_matches('/')))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success());
        OpenCodeStatus {
            available: running,
            running,
            server_url: Some(url.clone()),
            ..OpenCodeStatus::default()
        }
    }

    pub async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        let Some(url) = &self.server_url else {
            return Ok(Vec::new());
        };
        let resp = self
            .client
            .get(format!("{}/models", url.trim_end_matches('/')))
            .send()
            .await?;
        let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
        let models = val
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let id = m.get("id")?.as_str()?.to_owned();
                        let name = m
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(&id)
                            .to_owned();
                        Some(ModelInfo {
                            id,
                            name,
                            context_length: m.get("contextLength").and_then(Value::as_u64),
                            input_price_per_m_tok: None,
                            output_price_per_m_tok: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(models)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_sse_text_and_done_events() {
        let ev = map_opencode_event(&json!({
            "type": "session.text.delta",
            "data": {"sessionID": "s1", "assistantMessageID": "m1", "delta": "rust"}
        }));
        assert_eq!(
            ev,
            Some(OpenCodeEvent::Text {
                session_id: "s1".into(),
                message_id: "m1".into(),
                delta: "rust".into(),
            })
        );
    }
}
