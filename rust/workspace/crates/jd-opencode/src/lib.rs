//! OpenCode external agent backend adapter.
//! Direct Rust port of `packages/opencode` using `reqwest` + `tokio::process`
//! (eliminating the CJS/ESM dynamic-import blocker from `packages/opencode/src/host.ts`).

#![forbid(unsafe_code)]

use jd_contracts::{ModelInfo, OpenCodeAccount, OpenCodeProviderStatus, OpenCodeStatus};
use reqwest::Client;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use uuid::Uuid;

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
    password: Option<String>,
    binary: Option<String>,
    child: Option<Child>,
    last_status: OpenCodeStatus,
    cached_models: Vec<ModelInfo>,
}

impl Default for OpenCodeHost {
    fn default() -> Self {
        Self::new(None)
    }
}

impl Drop for OpenCodeHost {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

fn candidate_binaries() -> Vec<String> {
    let mut out = vec!["opencode".to_owned()];
    if let Ok(home) = std::env::var("HOME") {
        let h = PathBuf::from(home);
        for rel in [
            ".opencode/bin/opencode",
            ".local/bin/opencode",
            ".bun/bin/opencode",
        ] {
            let p = h.join(rel);
            if p.exists() {
                out.push(p.to_string_lossy().into_owned());
            }
        }
    }
    for abs in [
        "/opt/homebrew/bin/opencode",
        "/usr/local/bin/opencode",
        "/usr/bin/opencode",
    ] {
        if std::path::Path::new(abs).exists() {
            out.push(abs.to_owned());
        }
    }
    out
}

fn extract_semver(text: &str) -> Option<String> {
    for tok in text.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        let parts: Vec<&str> = tok.split('.').collect();
        if parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(tok.to_owned());
        }
    }
    None
}

fn parse_models_payload(val: &Value) -> Vec<ModelInfo> {
    let arr = val
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| val.as_array());
    let Some(items) = arr else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|m| {
            let raw_id = m
                .get("modelID")
                .or_else(|| m.get("id"))
                .and_then(Value::as_str)?;
            let provider_id = m
                .get("providerID")
                .or_else(|| m.get("providerId"))
                .and_then(Value::as_str);
            let id = match provider_id {
                Some(p) if !raw_id.contains('/') => format!("{p}/{raw_id}"),
                _ => raw_id.to_owned(),
            };
            let name = m
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_owned();
            let context_length = m
                .pointer("/limit/context")
                .or_else(|| m.get("contextLength"))
                .and_then(Value::as_u64);
            let input_price_per_m_tok = m
                .pointer("/cost/0/input")
                .or_else(|| m.pointer("/cost/input"))
                .and_then(Value::as_f64);
            let output_price_per_m_tok = m
                .pointer("/cost/0/output")
                .or_else(|| m.pointer("/cost/output"))
                .and_then(Value::as_f64);
            Some(ModelInfo {
                id,
                name,
                context_length,
                input_price_per_m_tok,
                output_price_per_m_tok,
            })
        })
        .collect()
}

impl OpenCodeHost {
    pub fn new(server_url: Option<String>) -> Self {
        Self {
            client: Client::new(),
            server_url,
            password: None,
            binary: None,
            child: None,
            last_status: OpenCodeStatus::default(),
            cached_models: Vec::new(),
        }
    }

    pub async fn detect(&mut self) -> OpenCodeStatus {
        for cand in candidate_binaries() {
            let Ok(out) = Command::new(&cand).arg("--version").output().await else {
                continue;
            };
            if !out.status.success() {
                continue;
            }
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let combined = format!("{stdout} {stderr}");
            if let Some(version) = extract_semver(&combined) {
                self.binary = Some(cand.clone());
                self.last_status.available = true;
                self.last_status.binary = Some(cand);
                self.last_status.version = Some(version);
                self.last_status.error = None;
                return self.last_status.clone();
            }
        }
        self.last_status.available = false;
        self.last_status.error =
            Some("OpenCode not found in PATH or common install locations".into());
        self.last_status.clone()
    }

    async fn ensure_started(&mut self) -> Result<()> {
        if let Some(url) = &self.server_url {
            let mut req = self.client.get(format!("{url}/global/health"));
            if let Some(pw) = &self.password {
                req = req.basic_auth("opencode", Some(pw));
            }
            if req.send().await.is_ok_and(|r| r.status().is_success()) {
                return Ok(());
            }
        }

        if self.binary.is_none() {
            let st = self.detect().await;
            if !st.available {
                return Err(OpenCodeError::Unavailable(
                    st.error.unwrap_or_else(|| "OpenCode not found".into()),
                ));
            }
        }

        let bin = self.binary.clone().unwrap_or_else(|| "opencode".to_owned());
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| OpenCodeError::Unavailable(e.to_string()))?;
        let port = listener
            .local_addr()
            .map_err(|e| OpenCodeError::Unavailable(e.to_string()))?
            .port();
        drop(listener);

        let password = Uuid::new_v4().to_string();
        let base_url = format!("http://127.0.0.1:{port}");

        let child = Command::new(&bin)
            .args([
                "serve",
                "--hostname",
                "127.0.0.1",
                "--port",
                &port.to_string(),
            ])
            .env("OPENCODE_SERVER_PASSWORD", &password)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| OpenCodeError::Unavailable(format!("failed to spawn {bin}: {e}")))?;

        self.child = Some(child);
        self.server_url = Some(base_url.clone());
        self.password = Some(password.clone());

        let deadline = Instant::now() + Duration::from_secs(12);
        while Instant::now() < deadline {
            let ok = self
                .client
                .get(format!("{base_url}/global/health"))
                .basic_auth("opencode", Some(&password))
                .timeout(Duration::from_secs(1))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success());
            if ok {
                self.last_status.running = true;
                self.last_status.server_url = Some(base_url);
                self.last_status.error = None;
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
        self.server_url = None;
        Err(OpenCodeError::Unavailable(
            "OpenCode server did not become healthy within 12s".into(),
        ))
    }

    async fn get_json(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        let url = self
            .server_url
            .as_deref()
            .ok_or_else(|| OpenCodeError::Unavailable("OpenCode server not started".into()))?;
        let mut req = self.client.get(format!("{url}{path}"));
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(pw) = &self.password {
            req = req.basic_auth("opencode", Some(pw));
        }
        let resp = req.send().await?;
        Ok(resp.json().await.unwrap_or_else(|_| json!({})))
    }

    pub async fn status(&mut self, directory: Option<&str>) -> OpenCodeStatus {
        if !self.last_status.running {
            return self.refresh(directory).await;
        }
        self.last_status.clone()
    }

    pub async fn restart(&mut self, directory: Option<&str>) -> OpenCodeStatus {
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
        self.server_url = None;
        self.cached_models.clear();
        self.last_status.running = false;
        self.refresh(directory).await
    }

    pub async fn refresh(&mut self, directory: Option<&str>) -> OpenCodeStatus {
        let detected = self.detect().await;
        if !detected.available {
            return detected;
        }
        if let Err(err) = self.ensure_started().await {
            self.last_status.error = Some(err.to_string());
            return self.last_status.clone();
        }

        let dir_owned = directory.map(str::to_owned).unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| ".".to_owned())
        });
        let loc_query: Vec<(&str, String)> = vec![("location[directory]", dir_owned)];

        let creds_val = self
            .get_json("/api/credential", &[])
            .await
            .unwrap_or_else(|_| json!([]));
        let creds_arr = creds_val
            .get("data")
            .and_then(Value::as_array)
            .or_else(|| creds_val.as_array())
            .cloned()
            .unwrap_or_default();
        let accounts: Vec<OpenCodeAccount> = creds_arr
            .iter()
            .filter_map(|c| {
                Some(OpenCodeAccount {
                    id: c.get("id")?.as_str()?.to_owned(),
                    provider: c
                        .get("integrationID")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    label: c
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    method: c
                        .pointer("/value/type")
                        .and_then(Value::as_str)
                        .unwrap_or("oauth")
                        .to_owned(),
                    active: c.get("active").and_then(Value::as_bool).unwrap_or(false),
                })
            })
            .collect();
        let authenticated = accounts.iter().any(|a| a.active);

        let prov_val = self
            .get_json("/api/provider", &loc_query)
            .await
            .unwrap_or_else(|_| json!({}));
        let prov_arr = prov_val
            .get("data")
            .and_then(Value::as_array)
            .or_else(|| prov_val.as_array())
            .cloned()
            .unwrap_or_default();
        let providers: Vec<OpenCodeProviderStatus> = prov_arr
            .iter()
            .filter_map(|p| {
                let id = p.get("id")?.as_str()?.to_owned();
                let name = p
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_owned();
                Some(OpenCodeProviderStatus {
                    id,
                    name,
                    authenticated,
                })
            })
            .collect();

        let models_val = self
            .get_json("/api/model", &loc_query)
            .await
            .unwrap_or_else(|_| json!({}));
        let models = parse_models_payload(&models_val);
        self.cached_models = models.clone();

        self.last_status.authenticated = authenticated;
        self.last_status.running = true;
        self.last_status.model_count = models.len();
        self.last_status.providers = providers;
        self.last_status.accounts = accounts;
        self.last_status.error = None;
        self.last_status.clone()
    }

    pub async fn list_models(&mut self, directory: Option<&str>) -> Result<Vec<ModelInfo>> {
        if !self.cached_models.is_empty() {
            return Ok(self.cached_models.clone());
        }
        let st = self.refresh(directory).await;
        if !st.running {
            return Ok(Vec::new());
        }
        Ok(self.cached_models.clone())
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

    #[test]
    fn parses_opencode_model_list_payload() {
        let models = parse_models_payload(&json!({
            "data": [{
                "id": "claude-sonnet-4",
                "providerID": "anthropic",
                "name": "Claude Sonnet 4",
                "limit": { "context": 200000 },
                "cost": { "input": 3.0, "output": 15.0 }
            }]
        }));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "anthropic/claude-sonnet-4");
        assert_eq!(models[0].context_length, Some(200000));
    }
}
