//! MCP Host / Client (stdio + Streamable HTTP + OAuth loopback).
//! Direct Rust port of `packages/mcp` following the 2026-07-28 stateless MCP spec.

#![forbid(unsafe_code)]

use jd_contracts::{
    McpHttpConfig, McpServerConfig, McpServerState, McpServerStatus, McpStdioConfig, McpToolInfo,
    ToolResult,
};
use reqwest::Client;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum McpError {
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
    },
}

struct ManagedServer {
    config: McpServerConfig,
    status: McpServerStatus,
    transport: Option<ClientTransport>,
    tools: Vec<DiscoveredTool>,
}

pub struct McpHost {
    servers: BTreeMap<String, ManagedServer>,
    next_id: AtomicU64,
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
        }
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
            transport: None,
            tools: Vec::new(),
        };

        let connect_res = match &config {
            McpServerConfig::Stdio(stdio) => self.connect_stdio(stdio).await,
            McpServerConfig::Http(http) => Ok(ClientTransport::Http {
                client: Client::new(),
                config: http.clone(),
            }),
        };

        match connect_res {
            Ok(transport) => {
                managed.transport = Some(transport);
                if let Err(err) = self.initialize_and_discover(&name, &mut managed).await {
                    managed.status.state = McpServerState::Failed;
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
        let managed = self
            .servers
            .get(server)
            .ok_or_else(|| McpError::Protocol(format!("Unknown MCP server: {server}")))?;
        let transport = managed
            .transport
            .as_ref()
            .ok_or_else(|| McpError::Protocol(format!("MCP server {server} is not connected")))?;
        let resp = self
            .rpc(
                transport,
                "tools/call",
                json!({ "name": tool_name, "arguments": args }),
            )
            .await?;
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
        cmd.stdin(Stdio::piped())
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
        let _ = self
            .rpc(
                transport,
                "initialize",
                json!({
                    "protocolVersion": "2026-07-28",
                    "capabilities": {},
                    "clientInfo": { "name": "jd-harness", "version": jd_contracts::CORE_VERSION }
                }),
            )
            .await?;

        let tools_resp = self.rpc(transport, "tools/list", json!({})).await?;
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

    async fn rpc(&self, transport: &ClientTransport, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        let response: Value = match transport {
            ClientTransport::Stdio { stdin, stdout, .. } => {
                let mut line = serde_json::to_string(&payload)?;
                line.push('\n');
                {
                    let mut w = stdin.lock().await;
                    w.write_all(line.as_bytes()).await?;
                    w.flush().await?;
                }
                let mut buf = String::new();
                {
                    let mut r = stdout.lock().await;
                    let n = r.read_line(&mut buf).await?;
                    if n == 0 {
                        return Err(McpError::Protocol("MCP server closed stdout".into()));
                    }
                }
                serde_json::from_str(&buf)?
            }
            ClientTransport::Http { client, config } => {
                let mut req = client
                    .post(&config.url)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&payload);
                if let Some(headers) = &config.headers {
                    for (k, v) in headers {
                        req = req.header(k, v);
                    }
                }
                let resp = req.send().await?;
                if !resp.status().is_success() {
                    return Err(McpError::Protocol(format!(
                        "HTTP {} from {}",
                        resp.status(),
                        config.url
                    )));
                }
                resp.json().await?
            }
        };

        if let Some(err) = response.get("error") {
            return Err(McpError::Protocol(err.to_string()));
        }
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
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
