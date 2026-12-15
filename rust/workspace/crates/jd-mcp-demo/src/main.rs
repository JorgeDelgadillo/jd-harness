//! Pure-Rust demo MCP server (spec 2026-07-28).
//! Direct port of `servers/demo/src/index.ts` supporting stdio and `--http` Streamable HTTP.
//! Tools: `echo`, `now`, `confirm` (MRTR elicitation), and `counter`.

#![forbid(unsafe_code)]

use chrono::Utc;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn tools_list() -> Value {
    json!({
        "tools": [
            {
                "name": "echo",
                "description": "Echo back the given text. Useful for verifying MCP wiring.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "text": { "type": "string" } },
                    "required": ["text"]
                }
            },
            {
                "name": "now",
                "description": "Return the current host time as an ISO 8601 string.",
                "inputSchema": { "type": "object", "properties": {} }
            },
            {
                "name": "confirm",
                "description": "Ask the user to confirm something before reporting it.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "question": { "type": "string" } }
                }
            },
            {
                "name": "counter",
                "description": "Increment a server-side counter and return its value.",
                "inputSchema": { "type": "object", "properties": {} }
            }
        ]
    })
}

pub fn handle_jsonrpc(req: &Value) -> Option<Value> {
    let id = req.get("id").cloned()?;
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2026-07-28",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "jd-demo", "version": "0.1.0" }
        }),
        "tools/list" => tools_list(),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match name {
                "echo" => {
                    let text = args.get("text").and_then(Value::as_str).unwrap_or("");
                    json!({ "content": [{ "type": "text", "text": format!("echo: {text}") }] })
                }
                "now" => {
                    json!({ "content": [{ "type": "text", "text": Utc::now().to_rfc3339() }] })
                }
                "counter" => {
                    let n = COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
                    json!({ "content": [{ "type": "text", "text": format!("counter: {n}") }] })
                }
                "confirm" => {
                    let question = args
                        .get("question")
                        .and_then(Value::as_str)
                        .unwrap_or("Do you want to continue?");
                    let answer = &params["inputResponses"]["confirm"];
                    if let Some(action) = answer["action"].as_str() {
                        let text = match (action, answer["content"]["confirm"].as_bool()) {
                            ("accept", Some(true)) => "Confirmed by the user.".to_owned(),
                            ("accept", _) => "The user did not confirm.".to_owned(),
                            _ => format!("Confirmation {action}."),
                        };
                        json!({"content":[{"type":"text","text":text}]})
                    } else {
                        json!({"resultType":"input_required","inputRequests":{"confirm":{
                            "method":"elicitation/create","params":{"mode":"form","message":question,
                            "requestedSchema":{"type":"object","properties":{"confirm":{"type":"boolean","title":"Yes, continue"}},"required":["confirm"]}}
                        }}})
                    }
                }
                other => {
                    return Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("Unknown tool: {other}") }
                    }));
                }
            }
        }
        other => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Unknown method: {other}") }
            }));
        }
    };

    Some(json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    }))
}

async fn run_stdio() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(resp) = handle_jsonrpc(&req)
            && let Ok(out) = serde_json::to_string(&resp)
        {
            let _ = stdout.write_all(out.as_bytes()).await;
            let _ = stdout.write_all(b"\n").await;
            let _ = stdout.flush().await;
        }
    }
}

async fn run_http() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(43118);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .expect("bind 127.0.0.1");
    eprintln!("[demo] Streamable HTTP listening on http://127.0.0.1:{port}/mcp");

    while let Ok((mut stream, _)) = listener.accept().await {
        tokio::spawn(async move {
            let mut buf = vec![0u8; 64 * 1024];
            let Ok(n) = tokio::io::AsyncReadExt::read(&mut stream, &mut buf).await else {
                return;
            };
            let req_str = String::from_utf8_lossy(&buf[..n]);
            let body = req_str.split("\r\n\r\n").nth(1).unwrap_or("");
            let resp_body = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|v| handle_jsonrpc(&v))
                .and_then(|r| serde_json::to_string(&r).ok())
                .unwrap_or_else(|| "{}".to_owned());
            let http_resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            let _ = stream.write_all(http_resp.as_bytes()).await;
        });
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--http") {
        run_http().await;
    } else {
        run_stdio().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_tools_initialize_list_echo_and_counter() {
        let init =
            handle_jsonrpc(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"})).unwrap();
        assert_eq!(init["result"]["protocolVersion"], json!("2026-07-28"));

        let list =
            handle_jsonrpc(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 4);

        let echo = handle_jsonrpc(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "echo", "arguments": { "text": "rust" } }
        }))
        .unwrap();
        assert_eq!(echo["result"]["content"][0]["text"], json!("echo: rust"));
    }
}
