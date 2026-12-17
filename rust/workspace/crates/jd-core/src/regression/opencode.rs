use super::*;
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};

/// A loopback OpenCode fixture. Separate connections let SSE stay open during replies.
async fn request(listener: &TcpListener, expected: &str) -> (TcpStream, Value) {
    loop {
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let path = line.trim_end_matches(" HTTP/1.1\r\n").to_owned();
        let mut len = 0;
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                len = n.trim().parse().unwrap();
            }
        }
        let mut bytes = vec![0; len];
        reader.read_exact(&mut bytes).await.unwrap();
        let mut stream = reader.into_inner();
        if path == "GET /api/event" {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n")
                .await
                .unwrap();
        } else {
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        }
        if path == "GET /global/health" {
            continue;
        }
        assert_eq!(path, expected);
        return (
            stream,
            if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap()
            },
        );
    }
}

async fn send(stream: &mut TcpStream, kind: &str, mut data: Value) {
    if data.get("sessionID").is_none() {
        data["sessionID"] = json!("ses_1");
    }
    let event = json!({"type":kind,"data":data});
    stream
        .write_all(format!("data: {event}\n\n").as_bytes())
        .await
        .unwrap();
}

async fn event(rx: &mut mpsc::UnboundedReceiver<CoreEvent>, expected: &str) -> Value {
    loop {
        let ev = rx.recv().await.unwrap();
        if ev.event == expected {
            return ev.params;
        }
        assert!(
            !ev.event.starts_with("permission.")
                && ev.event != "turn.completed"
                && ev.event != "turn.aborted",
            "unexpected {ev:?}"
        );
    }
}

#[tokio::test]
async fn routes_opencode_permissions_and_bills_only_new_usage() {
    tokio::time::timeout(Duration::from_secs(10), exercise_turns())
        .await
        .unwrap();
}

async fn exercise_turns() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (engine, mut rx, sid) = setup(vec![]).await;
    *engine.opencode.lock().await =
        jd_opencode::OpenCodeHost::new(Some(format!("http://{}", listener.local_addr().unwrap())));
    engine
        .dispatch(
            "1",
            "session.setBackend",
            json!({"sessionId":sid,"backend":"opencode"}),
        )
        .await;
    {
        let db = engine.storage.lock().unwrap();
        db.set_opencode_session_id(&sid, "ses_1").unwrap();
        db.record_opencode_usage(
            &sid,
            "opencode",
            jd_storage::OpenCodeUsageState {
                input_tokens: 10,
                output_tokens: 3,
                cost_usd: 0.25,
            },
            "t",
        )
        .unwrap();
    }
    for mode in ["once", "always", "reject", "external", "abort", "auto"] {
        if mode == "auto" {
            engine
                .dispatch("auto", "config.setPermissionMode", json!({"mode":"auto"}))
                .await;
        }
        engine
            .dispatch(
                "2",
                "message.send",
                json!({"sessionId":sid,"content":"test"}),
            )
            .await;
        let (mut sse, _) = request(&listener, "GET /api/event").await;
        request(&listener, "POST /api/session/ses_1/prompt").await;
        send(
            &mut sse,
            "permission.asked",
            json!({"sessionID":"other","id":"perm_2","action":"edit","resources":[]}),
        )
        .await;
        send(
            &mut sse,
            "permission.asked",
            json!({"id":"perm_1","action":"bash","resources":["npm test"],"message":"Run tests?"}),
        )
        .await;
        let mut local = Value::Null;
        if mode != "auto" {
            let params = event(&mut rx, "permission.requested").await;
            let req = &params["request"];
            assert_eq!(req["sessionId"], sid);
            assert_eq!(
                req["call"],
                json!({"callId":"perm_1","name":"bash","input":{"resources":["npm test"],"message":"Run tests?"}})
            );
            local = req["requestId"].clone();
            assert_ne!(local, "perm_1");
            match mode {
                "abort" => {
                    engine
                        .dispatch("3", "turn.abort", json!({"sessionId":sid}))
                        .await;
                }
                "external" => {
                    send(
                        &mut sse,
                        "permission.replied",
                        json!({"requestID":"perm_1","reply":"once"}),
                    )
                    .await
                }
                _ => {
                    engine.dispatch("3","permission.respond",json!({"requestId":local,"decision":if mode=="reject" {"deny"} else {"allow"},"remember":mode!="once"})).await;
                }
            }
        }
        if mode != "external" {
            let (_, body) =
                request(&listener, "POST /api/session/ses_1/permission/perm_1/reply").await;
            let expected = match mode {
                "abort" => "reject",
                "auto" => "once",
                other => other,
            };
            assert_eq!(body, json!({"decision":expected}));
        }
        if mode != "auto" {
            let decision = if matches!(mode, "abort" | "reject") {
                "deny"
            } else {
                "allow"
            };
            assert_eq!(
                event(&mut rx, "permission.resolved").await,
                json!({"requestId":local,"decision":decision})
            );
        }
        if mode == "abort" {
            request(&listener, "POST /api/session/ses_1/interrupt").await;
            event(&mut rx, "turn.aborted").await;
            continue;
        }
        for input in if mode == "once" {
            vec![15, 19, 19]
        } else {
            vec![19]
        } {
            send(
                &mut sse,
                "session.usage.updated",
                json!({"tokens":{"input":input,"output":5},"cost":0.5}),
            )
            .await;
        }
        send(&mut sse, "session.execution.succeeded", json!({})).await;
        event(&mut rx, "turn.completed").await;
        let db = engine.storage.lock().unwrap();
        let usage = db.list_messages(&sid).unwrap().pop().unwrap().usage;
        assert_eq!(
            usage,
            (mode == "once").then_some(Usage {
                input_tokens: 9,
                output_tokens: 2
            })
        );
    }
    let db = engine.storage.lock().unwrap();
    let metrics = db.get_session_metrics(&sid).unwrap();
    assert_eq!(
        (metrics.permission_prompts, metrics.permission_denials),
        (5, 2)
    );
    let totals = &db.get_usage_breakdown(Some(&sid)).unwrap()[0];
    assert_eq!(
        (totals.input_tokens, totals.output_tokens, totals.cost_usd),
        (19, 5, 0.5)
    );
    std::fs::remove_dir_all(&engine.home_dir).unwrap();
}
