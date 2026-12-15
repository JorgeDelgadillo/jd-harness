//! Multi-provider LLM streaming adapters for jd-harness.
//! Direct Rust port of `packages/providers` using `reqwest` + `eventsource-stream`.

#![forbid(unsafe_code)]

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use jd_contracts::{ContentBlock, ModelInfo, Role, Usage};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("provider error ({status}): {message}")]
    Api { status: u16, message: String },
    #[error("aborted")]
    Aborted,
}

pub type Result<T> = std::result::Result<T, ProviderError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderMessage {
    pub role: Role,
    pub content: Vec<ContentBlock>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct StreamRequest {
    pub api_key: String,
    pub model: String,
    pub system: String,
    pub messages: Vec<ProviderMessage>,
    pub tools: Vec<ToolSchema>,
    pub max_tokens: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    TextDelta(String),
    ToolCall {
        call_id: String,
        name: String,
        input: Value,
    },
    Done {
        usage: Usage,
    },
    Error(String),
}

#[async_trait]
pub trait LlmProvider: Send + Sync {
    fn id(&self) -> &'static str;

    async fn list_models(&self, api_key: &str) -> Result<Vec<ModelInfo>>;

    async fn stream(
        &self,
        req: StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<()>;
}

// ---------------------------------------------------------------------------
// Anthropic Messages API (native reqwest + SSE)
// ---------------------------------------------------------------------------

pub struct AnthropicProvider {
    client: Client,
    base_url: String,
}

impl Default for AnthropicProvider {
    fn default() -> Self {
        Self::new("https://api.anthropic.com")
    }
}

impl AnthropicProvider {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            client: Client::new(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
        }
    }
}

fn to_anthropic_messages(messages: &[ProviderMessage]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            let content: Vec<Value> = m
                .content
                .iter()
                .map(|b| match b {
                    ContentBlock::Text { text } => json!({"type": "text", "text": text}),
                    ContentBlock::ToolCall {
                        call_id,
                        name,
                        input,
                    } => json!({
                        "type": "tool_use",
                        "id": call_id,
                        "name": name,
                        "input": input
                    }),
                    ContentBlock::ToolResult {
                        call_id,
                        content,
                        is_error,
                    } => json!({
                        "type": "tool_result",
                        "tool_use_id": call_id,
                        "content": content,
                        "is_error": is_error
                    }),
                })
                .collect();
            json!({ "role": m.role.as_str(), "content": content })
        })
        .collect()
}

#[async_trait]
impl LlmProvider for AnthropicProvider {
    fn id(&self) -> &'static str {
        "anthropic"
    }

    async fn list_models(&self, _api_key: &str) -> Result<Vec<ModelInfo>> {
        Ok(vec![
            ModelInfo {
                id: "claude-sonnet-5-5".into(),
                name: "Claude Sonnet 5.5".into(),
                context_length: Some(200_000),
                input_price_per_m_tok: Some(3.0),
                output_price_per_m_tok: Some(15.0),
            },
            ModelInfo {
                id: "claude-opus-4-5".into(),
                name: "Claude Opus 4.5".into(),
                context_length: Some(200_000),
                input_price_per_m_tok: Some(15.0),
                output_price_per_m_tok: Some(75.0),
            },
        ])
    }

    async fn stream(
        &self,
        req: StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let mut body = json!({
            "model": req.model,
            "max_tokens": req.max_tokens,
            "system": req.system,
            "messages": to_anthropic_messages(&req.messages),
            "stream": true,
        });
        if !req.tools.is_empty() {
            body["tools"] = serde_json::to_value(&req.tools)?;
        }

        let resp = self
            .client
            .post(format!("{}/v1/messages", self.base_url))
            .header("x-api-key", &req.api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await?;

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let message = resp.text().await.unwrap_or_default();
            return Err(ProviderError::Api { status, message });
        }

        let mut sse = resp.bytes_stream().eventsource();
        let mut input_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut cur_tool: Option<(String, String, String)> = None;

        loop {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Aborted),
                item = sse.next() => {
                    let Some(ev) = item else { break };
                    let Ok(ev) = ev else { continue };
                    let Ok(data) = serde_json::from_str::<Value>(&ev.data) else { continue };
                    match ev.event.as_str() {
                        "message_start" => {
                            if let Some(u) = data.pointer("/message/usage/input_tokens").and_then(Value::as_i64) {
                                input_tokens = u;
                            }
                        }
                        "content_block_start" => {
                            if data.pointer("/content_block/type").and_then(Value::as_str) == Some("tool_use") {
                                let id = data.pointer("/content_block/id").and_then(Value::as_str).unwrap_or("").to_owned();
                                let name = data.pointer("/content_block/name").and_then(Value::as_str).unwrap_or("").to_owned();
                                cur_tool = Some((id, name, String::new()));
                            }
                        }
                        "content_block_delta" => {
                            let dtype = data.pointer("/delta/type").and_then(Value::as_str);
                            if dtype == Some("text_delta") {
                                if let Some(text) = data.pointer("/delta/text").and_then(Value::as_str) {
                                    let _ = tx.send(StreamEvent::TextDelta(text.to_owned())).await;
                                }
                            } else if dtype == Some("input_json_delta")
                                && let Some((_, _, ref mut buf)) = cur_tool
                                && let Some(part) = data.pointer("/delta/partial_json").and_then(Value::as_str)
                            {
                                buf.push_str(part);
                            }
                        }
                        "content_block_stop" => {
                            if let Some((call_id, name, raw_json)) = cur_tool.take() {
                                let input = serde_json::from_str(&raw_json).unwrap_or_else(|_| json!({}));
                                let _ = tx.send(StreamEvent::ToolCall { call_id, name, input }).await;
                            }
                        }
                        "message_delta" => {
                            if let Some(u) = data.pointer("/usage/output_tokens").and_then(Value::as_i64) {
                                output_tokens = u;
                            }
                        }
                        "error" => {
                            let msg = data.pointer("/error/message").and_then(Value::as_str).unwrap_or("Anthropic stream error").to_owned();
                            let _ = tx.send(StreamEvent::Error(msg)).await;
                        }
                        _ => {}
                    }
                }
            }
        }

        let _ = tx
            .send(StreamEvent::Done {
                usage: Usage {
                    input_tokens,
                    output_tokens,
                },
            })
            .await;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible (OpenAI, OpenRouter, Ollama)
// ---------------------------------------------------------------------------

pub struct OpenAiCompatibleProvider {
    id: &'static str,
    base_url: String,
    client: Client,
}

impl OpenAiCompatibleProvider {
    pub fn openai() -> Self {
        Self::new("openai", "https://api.openai.com/v1")
    }

    pub fn openrouter() -> Self {
        Self::new("openrouter", "https://openrouter.ai/api/v1")
    }

    pub fn ollama() -> Self {
        Self::new("ollama", "http://127.0.0.1:11434/v1")
    }

    pub fn new(id: &'static str, base_url: impl Into<String>) -> Self {
        Self {
            id,
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            client: Client::new(),
        }
    }
}

#[async_trait]
impl LlmProvider for OpenAiCompatibleProvider {
    fn id(&self) -> &'static str {
        self.id
    }

    async fn list_models(&self, api_key: &str) -> Result<Vec<ModelInfo>> {
        let mut req = self.client.get(format!("{}/models", self.base_url));
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }
        let resp = req.send().await?;
        if !resp.status().is_success() {
            return Ok(Vec::new());
        }
        let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        let models = val
            .get("data")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let id = m.get("id")?.as_str()?.to_owned();
                        let name = m
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(&id)
                            .to_owned();
                        let context_length = m.get("context_length").and_then(Value::as_u64);
                        Some(ModelInfo {
                            id,
                            name,
                            context_length,
                            input_price_per_m_tok: None,
                            output_price_per_m_tok: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(models)
    }

    async fn stream(
        &self,
        req: StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let mut msgs = vec![json!({"role": "system", "content": req.system})];
        for m in &req.messages {
            let mut text_parts: Vec<&str> = Vec::new();
            let mut tool_calls: Vec<Value> = Vec::new();
            let mut tool_results: Vec<(&str, &str)> = Vec::new();
            for b in &m.content {
                match b {
                    ContentBlock::Text { text } => {
                        if !text.is_empty() {
                            text_parts.push(text.as_str());
                        }
                    }
                    ContentBlock::ToolCall {
                        call_id,
                        name,
                        input,
                    } => {
                        tool_calls.push(json!({
                            "id": call_id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": serde_json::to_string(input).unwrap_or_else(|_| "{}".into()),
                            }
                        }));
                    }
                    ContentBlock::ToolResult {
                        call_id, content, ..
                    } => {
                        tool_results.push((call_id.as_str(), content.as_str()));
                    }
                }
            }
            if !tool_results.is_empty() {
                for (call_id, content) in tool_results {
                    msgs.push(json!({
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": content,
                    }));
                }
            } else if !tool_calls.is_empty() {
                let text = text_parts.join("\n");
                let mut msg = json!({
                    "role": "assistant",
                    "tool_calls": tool_calls,
                });
                if !text.is_empty() {
                    msg["content"] = Value::String(text);
                } else {
                    msg["content"] = Value::Null;
                }
                msgs.push(msg);
            } else {
                msgs.push(json!({
                    "role": m.role.as_str(),
                    "content": text_parts.join("\n"),
                }));
            }
        }

        let mut body = json!({
            "model": req.model,
            "messages": msgs,
            "stream": true,
            "stream_options": {"include_usage": true},
        });
        if !req.tools.is_empty() {
            let tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.input_schema
                        }
                    })
                })
                .collect();
            body["tools"] = Value::Array(tools);
        }

        let mut http_req = self
            .client
            .post(format!("{}/chat/completions", self.base_url))
            .json(&body);
        if self.id == "openrouter" {
            http_req = http_req
                .header(
                    "HTTP-Referer",
                    "https://github.com/JorgeDelgadillo/jd-harness",
                )
                .header("X-Title", "jd-harness");
        }
        if !req.api_key.is_empty() {
            http_req = http_req.bearer_auth(&req.api_key);
        }
        let resp = http_req.send().await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let message = resp.text().await.unwrap_or_default();
            return Err(ProviderError::Api { status, message });
        }

        let mut sse = resp.bytes_stream().eventsource();
        let mut input_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut pending_tools: std::collections::BTreeMap<u64, (String, String, String)> =
            std::collections::BTreeMap::new();

        loop {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Aborted),
                item = sse.next() => {
                    let Some(ev) = item else { break };
                    let Ok(ev) = ev else { continue };
                    if ev.data.trim() == "[DONE]" { break; }
                    let Ok(data) = serde_json::from_str::<Value>(&ev.data) else { continue };
                    if let Some(err_msg) = data.pointer("/error/message").and_then(Value::as_str) {
                        let _ = tx.send(StreamEvent::Error(err_msg.to_owned())).await;
                        continue;
                    }
                    if let Some(delta) = data.pointer("/choices/0/delta/content").and_then(Value::as_str) {
                        let _ = tx.send(StreamEvent::TextDelta(delta.to_owned())).await;
                    }
                    if let Some(tc_arr) = data.pointer("/choices/0/delta/tool_calls").and_then(Value::as_array) {
                        for tc in tc_arr {
                            let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0);
                            let entry = pending_tools.entry(idx).or_insert_with(|| {
                                (String::new(), String::new(), String::new())
                            });
                            if let Some(id) = tc.get("id").and_then(Value::as_str)
                                && !id.is_empty()
                            {
                                entry.0 = id.to_owned();
                            }
                            if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str)
                                && !name.is_empty()
                            {
                                entry.1.push_str(name);
                            }
                            if let Some(args) = tc.pointer("/function/arguments").and_then(Value::as_str) {
                                entry.2.push_str(args);
                            }
                        }
                    }
                    if let Some(u) = data.pointer("/usage/prompt_tokens").and_then(Value::as_i64) {
                        input_tokens = u;
                    }
                    if let Some(u) = data.pointer("/usage/completion_tokens").and_then(Value::as_i64) {
                        output_tokens = u;
                    }
                }
            }
        }

        for (idx, (call_id, name, raw_args)) in pending_tools {
            if name.is_empty() {
                continue;
            }
            let cid = if call_id.is_empty() {
                format!("call_{idx}")
            } else {
                call_id
            };
            let input = serde_json::from_str(&raw_args).unwrap_or_else(|_| json!({}));
            let _ = tx
                .send(StreamEvent::ToolCall {
                    call_id: cid,
                    name,
                    input,
                })
                .await;
        }

        let _ = tx
            .send(StreamEvent::Done {
                usage: Usage {
                    input_tokens,
                    output_tokens,
                },
            })
            .await;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Google Gemini native SSE
// ---------------------------------------------------------------------------

pub struct GoogleProvider {
    client: Client,
    base_url: String,
}

impl Default for GoogleProvider {
    fn default() -> Self {
        Self {
            client: Client::new(),
            base_url: "https://generativelanguage.googleapis.com/v1beta".to_owned(),
        }
    }
}

#[async_trait]
impl LlmProvider for GoogleProvider {
    fn id(&self) -> &'static str {
        "google"
    }

    async fn list_models(&self, api_key: &str) -> Result<Vec<ModelInfo>> {
        if !api_key.is_empty()
            && let Ok(resp) = self
                .client
                .get(format!("{}/models?pageSize=1000", self.base_url))
                .header("x-goog-api-key", api_key)
                .send()
                .await
            && resp.status().is_success()
            && let Ok(val) = resp.json::<Value>().await
            && let Some(arr) = val.get("models").and_then(Value::as_array)
        {
            let mut out: Vec<ModelInfo> = arr
                .iter()
                .filter(|m| {
                    m.get("supportedGenerationMethods")
                        .and_then(Value::as_array)
                        .is_some_and(|methods| {
                            methods
                                .iter()
                                .any(|v| v.as_str() == Some("generateContent"))
                        })
                })
                .filter_map(|m| {
                    let raw = m.get("name")?.as_str()?;
                    let id = raw.strip_prefix("models/").unwrap_or(raw).to_owned();
                    let name = m
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or(&id)
                        .to_owned();
                    Some(ModelInfo {
                        id,
                        name,
                        context_length: m.get("inputTokenLimit").and_then(Value::as_u64),
                        input_price_per_m_tok: None,
                        output_price_per_m_tok: None,
                    })
                })
                .collect();
            if !out.is_empty() {
                out.sort_by(|a, b| a.id.cmp(&b.id));
                return Ok(out);
            }
        }
        Ok(vec![
            ModelInfo {
                id: "gemini-2.5-pro".into(),
                name: "Gemini 2.5 Pro".into(),
                context_length: Some(1_000_000),
                input_price_per_m_tok: Some(1.25),
                output_price_per_m_tok: Some(10.0),
            },
            ModelInfo {
                id: "gemini-2.5-flash".into(),
                name: "Gemini 2.5 Flash".into(),
                context_length: Some(1_000_000),
                input_price_per_m_tok: Some(0.30),
                output_price_per_m_tok: Some(2.50),
            },
        ])
    }

    async fn stream(
        &self,
        req: StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let mut call_names = std::collections::HashMap::<String, String>::new();
        for m in &req.messages {
            for b in &m.content {
                if let ContentBlock::ToolCall { call_id, name, .. } = b {
                    call_names.insert(call_id.clone(), name.clone());
                }
            }
        }

        let mut contents: Vec<Value> = Vec::new();
        for m in &req.messages {
            let role = if m.role == Role::User {
                "user"
            } else {
                "model"
            };
            let mut parts: Vec<Value> = Vec::new();
            for b in &m.content {
                match b {
                    ContentBlock::Text { text } if !text.is_empty() => {
                        parts.push(json!({"text": text}));
                    }
                    ContentBlock::ToolCall { name, input, .. } => {
                        parts.push(json!({
                            "functionCall": { "name": name, "args": input }
                        }));
                    }
                    ContentBlock::ToolResult {
                        call_id,
                        content,
                        is_error,
                    } => {
                        let name = call_names
                            .get(call_id)
                            .map(String::as_str)
                            .unwrap_or("tool");
                        parts.push(json!({
                            "functionResponse": {
                                "name": name,
                                "response": { "content": content, "isError": is_error }
                            }
                        }));
                    }
                    _ => {}
                }
            }
            if !parts.is_empty() {
                contents.push(json!({"role": role, "parts": parts}));
            }
        }

        let model = req.model.strip_prefix("models/").unwrap_or(&req.model);
        let url = format!(
            "{}/models/{model}:streamGenerateContent?alt=sse",
            self.base_url
        );
        let mut body = json!({
            "systemInstruction": {"parts": [{"text": req.system}]},
            "contents": contents,
            "generationConfig": {"maxOutputTokens": req.max_tokens},
        });
        if !req.tools.is_empty() {
            let decls: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema
                    })
                })
                .collect();
            body["tools"] = json!([{ "functionDeclarations": decls }]);
        }

        let resp = self
            .client
            .post(&url)
            .header("x-goog-api-key", &req.api_key)
            .json(&body)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let message = resp.text().await.unwrap_or_default();
            return Err(ProviderError::Api { status, message });
        }

        let mut sse = resp.bytes_stream().eventsource();
        let mut input_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut call_seq = 0u64;
        let mut seen_calls = std::collections::HashSet::<String>::new();

        loop {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Aborted),
                item = sse.next() => {
                    let Some(ev) = item else { break };
                    let Ok(ev) = ev else { continue };
                    if ev.data.trim() == "[DONE]" { break; }
                    let Ok(data) = serde_json::from_str::<Value>(&ev.data) else { continue };
                    if let Some(err_msg) = data.pointer("/error/message").and_then(Value::as_str) {
                        let _ = tx.send(StreamEvent::Error(err_msg.to_owned())).await;
                        continue;
                    }
                    if let Some(parts) = data.pointer("/candidates/0/content/parts").and_then(Value::as_array) {
                        for part in parts {
                            if let Some(text) = part.get("text").and_then(Value::as_str)
                                && !text.is_empty()
                            {
                                let _ = tx.send(StreamEvent::TextDelta(text.to_owned())).await;
                            }
                            if let Some(fc) = part.get("functionCall")
                                && let Some(name) = fc.get("name").and_then(Value::as_str)
                            {
                                let input = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                                let dedup = format!("{name}:{input}");
                                if seen_calls.insert(dedup) {
                                    call_seq += 1;
                                    let _ = tx.send(StreamEvent::ToolCall {
                                        call_id: format!("gemini-call-{call_seq}"),
                                        name: name.to_owned(),
                                        input,
                                    }).await;
                                }
                            }
                        }
                    }
                    if let Some(u) = data.pointer("/usageMetadata/promptTokenCount").and_then(Value::as_i64) {
                        input_tokens = u;
                    }
                    if let Some(u) = data.pointer("/usageMetadata/candidatesTokenCount").and_then(Value::as_i64) {
                        output_tokens = u;
                    }
                }
            }
        }
        let _ = tx
            .send(StreamEvent::Done {
                usage: Usage {
                    input_tokens,
                    output_tokens,
                },
            })
            .await;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Deterministic FakeProvider (for tests & smoke verification)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct FakeProvider {
    scripted: Arc<Mutex<Vec<Vec<StreamEvent>>>>,
}

impl FakeProvider {
    pub fn with_turns(turns: Vec<Vec<StreamEvent>>) -> Self {
        Self {
            scripted: Arc::new(Mutex::new(turns)),
        }
    }
}

#[async_trait]
impl LlmProvider for FakeProvider {
    fn id(&self) -> &'static str {
        "fake"
    }

    async fn list_models(&self, _api_key: &str) -> Result<Vec<ModelInfo>> {
        Ok(vec![ModelInfo {
            id: "fake-model".into(),
            name: "Fake Model".into(),
            context_length: Some(128_000),
            input_price_per_m_tok: Some(0.0),
            output_price_per_m_tok: Some(0.0),
        }])
    }

    async fn stream(
        &self,
        _req: StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let events = {
            let mut guard = self.scripted.lock().expect("fake provider lock");
            if guard.is_empty() {
                vec![
                    StreamEvent::TextDelta("Hello from Rust fake provider.".into()),
                    StreamEvent::Done {
                        usage: Usage {
                            input_tokens: 10,
                            output_tokens: 6,
                        },
                    },
                ]
            } else {
                guard.remove(0)
            }
        };
        for ev in events {
            if cancel.is_cancelled() {
                return Err(ProviderError::Aborted);
            }
            let _ = tx.send(ev).await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fake_provider_streams_scripted_events() {
        let fake = FakeProvider::with_turns(vec![vec![
            StreamEvent::TextDelta("hi".into()),
            StreamEvent::Done {
                usage: Usage {
                    input_tokens: 4,
                    output_tokens: 2,
                },
            },
        ]]);
        let (tx, mut rx) = mpsc::channel(8);
        fake.stream(
            StreamRequest {
                api_key: String::new(),
                model: "fake-model".into(),
                system: String::new(),
                messages: vec![],
                tools: vec![],
                max_tokens: 1024,
            },
            tx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(rx.recv().await, Some(StreamEvent::TextDelta("hi".into())));
    }
}
