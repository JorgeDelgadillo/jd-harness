//! MCP Host / Client (stdio + Streamable HTTP).
//! Direct Rust port of `packages/mcp` following the 2026-07-28 stateless MCP spec.

#![forbid(unsafe_code)]
pub mod oauth;

use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use jd_contracts::{
    McpHttpConfig, McpServerConfig, McpServerState, McpServerStatus, McpStdioConfig, McpToolInfo,
    ToolResult,
};
use reqwest::Client;
use std::future::Future;

const VERSION: &str = "2026-07-28";

async fn no_input(_: Value) -> Result<Value> {
    Err(McpError::Protocol(
        "No elicitation handler available".into(),
    ))
}
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
    #[error("OAuth authorization required")]
    AuthRequired,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("mcp protocol error: {0}")]
    Protocol(String),
}

pub type Result<T> = std::result::Result<T, McpError>;

#[derive(Debug, Clone)]
pub struct DiscoveredTool {
    pub info: McpToolInfo,
    pub input_schema: Value,
}

enum ClientTransport {
    Stdio {
        #[allow(dead_code)]
        child: Box<Child>,
        stdin: Mutex<ChildStdin>,
        stdout: Mutex<BufReader<ChildStdout>>,
    },
    Http {
        client: Client,
        config: McpHttpConfig,
        auth: Option<oauth::Authorization>,
    },
}

struct ManagedServer {
    config: McpServerConfig,
    status: McpServerStatus,
    login: Option<tokio::sync::oneshot::Sender<()>>,
    transport: Option<ClientTransport>,
    tools: Vec<DiscoveredTool>,
}

pub struct McpHost {
    servers: BTreeMap<String, ManagedServer>,
    next_id: AtomicU64,
    vault: Option<oauth::Vault>,
}

impl Default for McpHost {
    fn default() -> Self {
        Self::new()
    }
}

impl McpHost {
    pub fn new() -> Self {
        Self {
            servers: BTreeMap::new(),
            next_id: AtomicU64::new(1),
            vault: None,
        }
    }

    pub fn set_vault(&mut self, vault: oauth::Vault) {
        self.vault = Some(vault);
    }

    fn connect_http(&self, name: &str, cfg: &McpHttpConfig) -> Result<ClientTransport> {
        let auth = match cfg.auth.as_deref() {
            Some("oauth") => {
                if cfg
                    .headers
                    .as_ref()
                    .is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case("authorization")))
                {
                    return Err(McpError::Protocol(
                        "Do not combine OAuth and Authorization headers".into(),
                    ));
                }
                let vault = self.vault.clone().ok_or_else(|| {
                    McpError::Protocol("OAuth requires the desktop keychain".into())
                })?;
                Some(oauth::Authorization::new(vault, name, cfg)?)
            }
            Some("none") | None => None,
            _ => return Err(McpError::Protocol("Unknown authentication method".into())),
        };
        Ok(ClientTransport::Http {
            client: oauth::http_client()?,
            config: cfg.clone(),
            auth,
        })
    }

    pub fn begin_login(
        &mut self,
        name: &str,
    ) -> Result<(
        oauth::Authorization,
        McpServerStatus,
        tokio::sync::oneshot::Receiver<()>,
    )> {
        let server = self
            .servers
            .get_mut(name)
            .ok_or_else(|| McpError::Protocol("Missing server".into()))?;
        let Some(ClientTransport::Http {
            auth: Some(auth), ..
        }) = &server.transport
        else {
            return Err(McpError::Protocol(
                "Server is not configured for OAuth".into(),
            ));
        };
        if server.login.as_ref().is_some_and(|tx| !tx.is_closed()) {
            return Err(McpError::Protocol("Authorization in progress".into()));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        server.login = Some(tx);
        Ok((auth.clone(), server.status.clone(), rx))
    }

    pub fn forget_server(&mut self, name: &str) -> Result<()> {
        if let Some(ClientTransport::Http {
            auth: Some(auth), ..
        }) = self.servers.get(name).and_then(|s| s.transport.as_ref())
        {
            auth.clear()?;
        }
        self.remove_server(name);
        Ok(())
    }

    pub fn list_statuses(&self) -> Vec<McpServerStatus> {
        self.servers.values().map(|s| s.status.clone()).collect()
    }

    pub fn list_tools(&self, server_filter: Option<&str>) -> Vec<McpToolInfo> {
        self.servers
            .iter()
            .filter(|(name, _)| server_filter.is_none_or(|f| f == name.as_str()))
            .flat_map(|(_, s)| s.tools.iter().map(|t| t.info.clone()))
            .collect()
    }

    pub fn list_discovered_tools(&self, server_filter: Option<&str>) -> Vec<DiscoveredTool> {
        self.servers
            .iter()
            .filter(|(name, _)| server_filter.is_none_or(|f| f == name.as_str()))
            .flat_map(|(_, s)| s.tools.iter().cloned())
            .collect()
    }

    pub async fn restart_server(&mut self, name: &str) -> Result<McpServerStatus> {
        let cfg = self
            .servers
            .get(name)
            .map(|m| m.config.clone())
            .ok_or_else(|| McpError::Protocol(format!("Unknown MCP server: {name}")))?;
        self.servers.remove(name);
        self.add_server(name.to_owned(), cfg).await
    }

    pub async fn add_server(
        &mut self,
        name: String,
        config: McpServerConfig,
    ) -> Result<McpServerStatus> {
        let transport_kind = config.transport();
        let mut managed = ManagedServer {
            config: config.clone(),
            status: McpServerStatus {
                name: name.clone(),
                transport: transport_kind,
                state: McpServerState::Starting,
                error: None,
                tool_count: 0,
                auth_url: None,
            },
            login: None,
            transport: None,
            tools: Vec::new(),
        };

        let connect_res = match &config {
            McpServerConfig::Stdio(stdio) => self.connect_stdio(stdio).await,
            McpServerConfig::Http(http) => self.connect_http(&name, http),
        };

        match connect_res {
            Ok(transport) => {
                managed.transport = Some(transport);
                if let Err(err) = self.initialize_and_discover(&name, &mut managed).await {
                    managed.status.state = if matches!(err, McpError::AuthRequired) {
                        McpServerState::AuthRequired
                    } else {
                        McpServerState::Failed
                    };
                    managed.status.error = Some(err.to_string());
                } else {
                    managed.status.state = McpServerState::Connected;
                    managed.status.tool_count = managed.tools.len();
                }
            }
            Err(err) => {
                managed.status.state = McpServerState::Failed;
                managed.status.error = Some(err.to_string());
            }
        }

        let status = managed.status.clone();
        self.servers.insert(name, managed);
        Ok(status)
    }

    pub fn remove_server(&mut self, name: &str) {
        if let Some(mut managed) = self.servers.remove(name)
            && let Some(ClientTransport::Stdio { mut child, .. }) = managed.transport.take()
        {
            let _ = child.start_kill();
        }
    }

    pub fn shutdown(&mut self) {
        let names: Vec<String> = self.servers.keys().cloned().collect();
        for name in names {
            self.remove_server(&name);
        }
    }

    pub async fn call_tool(
        &self,
        server: &str,
        tool_name: &str,
        args: Value,
    ) -> Result<ToolResult> {
        self.call_with_input(server, tool_name, args, no_input)
            .await
    }

    pub async fn call_with_input<F, Fut>(
        &self,
        server: &str,
        tool_name: &str,
        args: Value,
        ask: F,
    ) -> Result<ToolResult>
    where
        F: Fn(Value) -> Fut,
        Fut: Future<Output = Result<Value>>,
    {
        let managed = self
            .servers
            .get(server)
            .ok_or_else(|| McpError::Protocol(format!("Unknown MCP server: {server}")))?;
        let transport = managed
            .transport
            .as_ref()
            .ok_or_else(|| McpError::Protocol(format!("MCP server {server} is not connected")))?;
        let original = json!({"name":tool_name,"arguments":args});
        let mut params = original.clone();
        let mut rounds = 0;
        let resp = loop {
            let response = self.rpc(transport, "tools/call", params, &ask).await?;
            if response["resultType"] != "input_required" {
                break response;
            }
            rounds += 1;
            if rounds > 5 {
                return Err(McpError::Protocol("Too many input rounds".into()));
            }
            let requests = response["inputRequests"]
                .as_object()
                .filter(|m| !m.is_empty() && m.len() <= 16)
                .ok_or_else(|| McpError::Protocol("Invalid input requests".into()))?;
            let mut answers = json!({});
            for (key, request) in requests {
                if request["method"] != "elicitation/create" {
                    return Err(McpError::Protocol("Unsupported input method".into()));
                }
                answers[key] = ask(request["params"].clone()).await?;
            }
            params = original.clone();
            params["inputResponses"] = answers;
            if let Some(state) = response.get("requestState") {
                params["requestState"] = state.clone();
            }
        };
        let is_error = resp
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let content = resp
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|i| i.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        Ok(ToolResult { content, is_error })
    }

    async fn connect_stdio(&self, cfg: &McpStdioConfig) -> Result<ClientTransport> {
        let mut cmd = Command::new(&cfg.command);
        if let Some(args) = &cfg.args {
            cmd.args(args);
        }
        if let Some(cwd) = &cfg.cwd {
            cmd.current_dir(cwd);
        }
        if let Some(env) = &cfg.env {
            cmd.envs(env);
        }
        cmd.kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Protocol("failed to capture child stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Protocol("failed to capture child stdout".into()))?;
        Ok(ClientTransport::Stdio {
            child: Box::new(child),
            stdin: Mutex::new(stdin),
            stdout: Mutex::new(BufReader::new(stdout)),
        })
    }

    async fn initialize_and_discover(
        &self,
        server_name: &str,
        managed: &mut ManagedServer,
    ) -> Result<()> {
        let transport = managed
            .transport
            .as_ref()
            .ok_or_else(|| McpError::Protocol("missing transport".into()))?;
        // The bundled SDK's stdio adapter negotiates capabilities at startup.
        // HTTP uses a self-contained envelope on each request.
        if matches!(transport, ClientTransport::Stdio { .. }) {
            self.rpc(
                transport,
                "initialize",
                json!({
                    "protocolVersion":VERSION,
                    "capabilities":{"elicitation":{"form":{},"url":{}}},
                    "clientInfo":{"name":"jd-harness","version":jd_contracts::CORE_VERSION}
                }),
                &no_input,
            )
            .await?;
        }
        let tools_resp = self
            .rpc(transport, "tools/list", json!({}), &no_input)
            .await?;
        let mut discovered = Vec::new();
        if let Some(arr) = tools_resp.get("tools").and_then(Value::as_array) {
            for t in arr {
                let Some(name) = t.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let description = t
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let input_schema = t
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object"}));
                discovered.push(DiscoveredTool {
                    info: McpToolInfo {
                        server: server_name.to_owned(),
                        name: name.to_owned(),
                        prefixed_name: format!("mcp__{server_name}__{name}"),
                        description,
                    },
                    input_schema,
                });
            }
        }
        managed.tools = discovered;
        Ok(())
    }

    async fn rpc<F, Fut>(
        &self,
        transport: &ClientTransport,
        method: &str,
        mut params: Value,
        ask: &F,
    ) -> Result<Value>
    where
        F: Fn(Value) -> Fut,
        Fut: Future<Output = Result<Value>>,
    {
        if matches!(transport, ClientTransport::Http { .. }) {
            params["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion":VERSION,
                "io.modelcontextprotocol/clientInfo":{"name":"jd-harness","version":jd_contracts::CORE_VERSION},
                "io.modelcontextprotocol/clientCapabilities":{"elicitation":{"form":{},"url":{}}}
            });
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        let response: Value = match transport {
            ClientTransport::Stdio { stdin, stdout, .. } => {
                let mut w = stdin.lock().await;
                let mut r = stdout.lock().await;
                w.write_all(format!("{payload}\n").as_bytes()).await?;
                w.flush().await?;
                let mut rounds = 0;
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).await? == 0 {
                        return Err(McpError::Protocol("MCP server closed stdout".into()));
                    }
                    let msg: Value = serde_json::from_str(&line)?;
                    if msg.get("method").is_none() {
                        if msg["id"] == id {
                            break msg;
                        }
                        continue;
                    }
                    if let Some(request_id) = msg.get("id") {
                        rounds += 1;
                        if msg["method"] != "elicitation/create" || rounds > 5 {
                            return Err(McpError::Protocol("Unsupported server request".into()));
                        }
                        let answer = ask(msg["params"].clone()).await?;
                        let reply = json!({"jsonrpc":"2.0","id":request_id,"result":answer});
                        w.write_all(format!("{reply}\n").as_bytes()).await?;
                        w.flush().await?;
                    }
                }
            }
            ClientTransport::Http {
                client,
                config,
                auth,
            } => {
                let mut req = client
                    .post(&config.url)
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", VERSION)
                    .header("Mcp-Method", method)
                    .json(&payload);
                if let Some(name) = payload["params"]["name"].as_str() {
                    req = req.header("Mcp-Name", name);
                }
                if let Some(headers) = &config.headers {
                    for (k, v) in headers {
                        req = req.header(k, v);
                    }
                }
                if let Some(auth) = auth {
                    req = req.bearer_auth(auth.access(client).await?);
                }
                let resp = req.send().await?;
                if resp.status() == 401 && auth.is_some() {
                    return Err(McpError::AuthRequired);
                }
                if !resp.status().is_success() {
                    return Err(McpError::Protocol(format!(
                        "HTTP {} from {}",
                        resp.status(),
                        config.url
                    )));
                }
                if resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.starts_with("text/event-stream"))
                {
                    let mut events = resp.bytes_stream().eventsource();
                    loop {
                        let event = events
                            .next()
                            .await
                            .ok_or_else(|| {
                                McpError::Protocol("MCP stream closed without a response".into())
                            })?
                            .map_err(|e| McpError::Protocol(e.to_string()))?;
                        if event.data.trim().is_empty() {
                            continue;
                        }
                        let msg: Value = serde_json::from_str(&event.data)?;
                        if msg["id"] == id && msg.get("method").is_none() {
                            break msg;
                        }
                    }
                } else {
                    resp.json().await?
                }
            }
        };

        if response["id"] != id {
            return Err(McpError::Protocol("Mismatched response id".into()));
        }
        if let Some(err) = response.get("error") {
            return Err(McpError::Protocol(err.to_string()));
        }
        response
            .get("result")
            .cloned()
            .ok_or_else(|| McpError::Protocol("Missing RPC result".into()))
    }

    pub fn config_of(&self, name: &str) -> Option<&McpServerConfig> {
        self.servers.get(name).map(|m| &m.config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_host_reports_no_servers_or_tools() {
        let host = McpHost::new();
        assert!(host.list_statuses().is_empty());
        assert!(host.list_tools(None).is_empty());
    }
}

#[cfg(test)]
mod http_tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn stateless_http_sse_retries_with_answers_and_opaque_state() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for i in 0..3 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(socket);
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    assert!(stream.read_line(&mut line).await.unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    headers.push_str(&line.to_ascii_lowercase());
                }
                let len = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                let mut body = vec![0; len];
                stream.read_exact(&mut body).await.unwrap();
                let req: Value = serde_json::from_slice(&body).unwrap();
                assert!(headers.contains("mcp-protocol-version: 2026-07-28"));
                assert_eq!(
                    req["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"],
                    VERSION
                );
                if i > 0 {
                    assert!(headers.contains("mcp-name: confirm"));
                    assert!(headers.contains("mcp-method: tools/call"));
                }
                let result = match i {
                    0 => json!({"tools":[{"name":"confirm"}]}),
                    1 => {
                        json!({"resultType":"input_required","requestState":"opaque","inputRequests":{"q":{"method":"elicitation/create","params":{"message":"Continue?"}}}})
                    }
                    _ => {
                        assert_eq!(req["params"]["inputResponses"]["q"]["action"], "decline");
                        assert_eq!(req["params"]["requestState"], "opaque");
                        json!({"content":[{"type":"text","text":"Declined"}]})
                    }
                };
                let response = json!({"jsonrpc":"2.0","id":req["id"],"result":result});
                let body = format!(
                    "data: {{\"method\":\"notifications/progress\"}}\n\ndata: {response}\n\n"
                );
                stream.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let mut host = McpHost::new();
        let cfg = serde_json::from_value(json!({"url":url})).unwrap();
        let status = host.add_server("remote".into(), cfg).await.unwrap();
        assert_eq!(status.tool_count, 1, "{status:?}");
        let res = host
            .call_with_input("remote", "confirm", json!({}), |prompt| async move {
                assert_eq!(prompt["message"], "Continue?");
                Ok(json!({"action":"decline"}))
            })
            .await
            .unwrap();
        assert_eq!(res.content, "Declined");
        server.await.unwrap();
    }
}
