//! Embeddable pure-Rust jd-core library + bidirectional JSON-Lines stdio server loop.

#![forbid(unsafe_code)]

pub mod engine;
pub mod tools;

use engine::{CoreEngine, ShellRpc};
use jd_contracts::{CORE_VERSION, CoreEvent, CoreRequest, CoreResponse};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

pub async fn run_stdio_server(home_dir: PathBuf, default_workdir: String) -> Result<(), String> {
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<CoreEvent>();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let pending_shell: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));

    let shell_rpc = ShellRpc::new(out_tx.clone(), Arc::clone(&pending_shell));
    let mut engine =
        CoreEngine::open(home_dir, default_workdir, event_tx)?.with_shell_rpc(shell_rpc);

    let writer_task = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = out_rx.recv().await {
            if stdout.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdout.write_all(b"\n").await.is_err() {
                break;
            }
            let _ = stdout.flush().await;
        }
    });

    let out_tx_events = out_tx.clone();
    let event_task = tokio::spawn(async move {
        while let Some(ev) = event_rx.recv().await {
            if let Ok(line) = serde_json::to_string(&ev) {
                let _ = out_tx_events.send(line);
            }
        }
    });

    let ready = CoreEvent::new("core.ready", json!({ "version": CORE_VERSION }));
    if let Ok(line) = serde_json::to_string(&ready) {
        let _ = out_tx.send(line);
    }

    // Separate stdin reader task so reverse-RPC responses (`secrets.get`) are
    // delivered immediately even while `engine.dispatch` is awaiting them.
    let (req_tx, mut req_rx) = mpsc::unbounded_channel::<CoreRequest>();
    let pending_reader = Arc::clone(&pending_shell);
    let reader_task = tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            match val.get("kind").and_then(Value::as_str) {
                Some("request") => {
                    if let Ok(req) = serde_json::from_value::<CoreRequest>(val) {
                        let _ = req_tx.send(req);
                    }
                }
                Some("response") => {
                    if let Ok(resp) = serde_json::from_value::<CoreResponse>(val) {
                        let sender = pending_reader
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&resp.id);
                        if let Some(tx) = sender {
                            let _ = tx.send(resp.result.unwrap_or(Value::Null));
                        }
                    }
                }
                _ => {}
            }
        }
    });

    while let Some(req) = req_rx.recv().await {
        let params = req.params.unwrap_or(Value::Object(Default::default()));
        let resp = engine.dispatch(&req.id, &req.method, params).await;
        if let Ok(resp_line) = serde_json::to_string(&resp) {
            let _ = out_tx.send(resp_line);
        }
    }

    drop(out_tx);
    drop(engine);
    let _ = reader_task.await;
    let _ = event_task.await;
    let _ = writer_task.await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use jd_providers::{FakeProvider, StreamEvent};
    use std::sync::Arc;

    #[tokio::test]
    async fn engine_handles_full_session_and_fake_turn() {
        let tmp = std::env::temp_dir().join(format!("jd-core-test-{}", uuid::Uuid::new_v4()));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let fake = FakeProvider::with_turns(vec![vec![
            StreamEvent::TextDelta("Rust core works!".into()),
            StreamEvent::Done {
                usage: jd_contracts::Usage {
                    input_tokens: 12,
                    output_tokens: 5,
                },
            },
        ]]);
        let mut engine = CoreEngine::open(tmp.clone(), tmp.to_string_lossy().into_owned(), tx)
            .unwrap()
            .with_provider(Arc::new(fake));

        let create = engine
            .dispatch("1", "session.create", json!({"title": "test"}))
            .await;
        let sid = create.result.unwrap()["id"].as_str().unwrap().to_owned();

        let send = engine
            .dispatch(
                "2",
                "message.send",
                json!({"sessionId": sid, "content": "hello"}),
            )
            .await;
        assert!(send.error.is_none());

        let mut saw_completed = false;
        while let Some(ev) = rx.recv().await {
            if ev.event == "turn.completed" {
                saw_completed = true;
                break;
            }
        }
        assert!(saw_completed);

        let open = engine
            .dispatch("3", "session.open", json!({"sessionId": sid}))
            .await;
        let msgs = open.result.unwrap()["messages"].as_array().unwrap().clone();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1]["content"][0]["text"], json!("Rust core works!"));
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn engine_executes_multi_step_tool_loop() {
        let tmp = std::env::temp_dir().join(format!("jd-core-tool-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("hello.txt"), "hello from rust tool").unwrap();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let fake = FakeProvider::with_turns(vec![
            vec![
                StreamEvent::ToolCall {
                    call_id: "c1".into(),
                    name: "read_file".into(),
                    input: json!({"path": "hello.txt"}),
                },
                StreamEvent::Done {
                    usage: jd_contracts::Usage {
                        input_tokens: 10,
                        output_tokens: 4,
                    },
                },
            ],
            vec![
                StreamEvent::TextDelta("File says: hello from rust tool".into()),
                StreamEvent::Done {
                    usage: jd_contracts::Usage {
                        input_tokens: 20,
                        output_tokens: 8,
                    },
                },
            ],
        ]);
        let mut engine = CoreEngine::open(tmp.clone(), tmp.to_string_lossy().into_owned(), tx)
            .unwrap()
            .with_provider(Arc::new(fake));

        let create = engine
            .dispatch("1", "session.create", json!({"title": "tool-test"}))
            .await;
        let sid = create.result.unwrap()["id"].as_str().unwrap().to_owned();
        let send = engine
            .dispatch(
                "2",
                "message.send",
                json!({"sessionId": sid, "content": "read hello.txt"}),
            )
            .await;
        assert!(send.error.is_none());

        let mut saw_tool_done = false;
        while let Some(ev) = rx.recv().await {
            if ev.event == "toolcall.updated" && ev.params["call"]["state"] == json!("done") {
                saw_tool_done = true;
            }
            if ev.event == "turn.completed" {
                break;
            }
        }
        assert!(saw_tool_done);

        let open = engine
            .dispatch("3", "session.open", json!({"sessionId": sid}))
            .await;
        let msgs = open.result.unwrap()["messages"].as_array().unwrap().clone();
        // user -> assistant(tool_call) -> user(tool_result) -> assistant(final text)
        assert_eq!(msgs.len(), 4);
        assert_eq!(
            msgs[2]["content"][0]["content"],
            json!("hello from rust tool")
        );
        assert_eq!(
            msgs[3]["content"][0]["text"],
            json!("File says: hello from rust tool")
        );
        let _ = std::fs::remove_dir_all(tmp);
    }
}
