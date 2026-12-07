//! Embeddable pure-Rust jd-core library + JSON-Lines stdio server loop.

#![forbid(unsafe_code)]

pub mod engine;
pub mod tools;

use engine::CoreEngine;
use jd_contracts::{CORE_VERSION, CoreEvent, CoreRequest};
use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

pub async fn run_stdio_server(home_dir: PathBuf, default_workdir: String) -> Result<(), String> {
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<CoreEvent>();
    let mut engine = CoreEngine::open(home_dir, default_workdir, event_tx)?;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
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

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<CoreRequest>(trimmed) else {
            continue;
        };
        if req.kind != "request" {
            continue;
        }
        let params = req.params.unwrap_or(Value::Object(Default::default()));
        let resp = engine.dispatch(&req.id, &req.method, params).await;
        if let Ok(resp_line) = serde_json::to_string(&resp) {
            let _ = out_tx.send(resp_line);
        }
    }

    drop(out_tx);
    drop(engine);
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

        let open = engine
            .dispatch("3", "session.open", json!({"sessionId": sid}))
            .await;
        let msgs = open.result.unwrap()["messages"].as_array().unwrap().clone();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1]["content"][0]["text"], json!("Rust core works!"));

        let mut saw_completed = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.event == "turn.completed" {
                saw_completed = true;
            }
        }
        assert!(saw_completed);
        let _ = std::fs::remove_dir_all(tmp);
    }
}
