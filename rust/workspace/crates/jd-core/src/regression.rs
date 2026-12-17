use super::*;
use jd_contracts::{ContentBlock, Message, Role, Usage};
use jd_providers::{FakeProvider, StreamEvent};
use std::time::Duration;

fn response(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta(text.into()),
        StreamEvent::Done {
            usage: Usage {
                input_tokens: 1,
                output_tokens: 1,
            },
        },
    ]
}

async fn setup(
    turns: Vec<Vec<StreamEvent>>,
) -> (CoreEngine, mpsc::UnboundedReceiver<CoreEvent>, String) {
    let tmp = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let (tx, rx) = mpsc::unbounded_channel();
    let engine = CoreEngine::open(tmp.clone(), tmp.to_string_lossy().into_owned(), tx)
        .unwrap()
        .with_provider(Arc::new(FakeProvider::with_turns(turns)));
    let sid = engine
        .dispatch("1", "session.create", json!({}))
        .await
        .result
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    (engine, rx, sid)
}

async fn until(rx: &mut mpsc::UnboundedReceiver<CoreEvent>, event: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let next = rx.recv().await.unwrap().event;
            if next == event {
                return;
            }
            assert!(
                !matches!(next.as_str(), "turn.completed" | "turn.aborted"),
                "unexpected {next}"
            );
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn abort_during_permission_closes_once_and_releases_turn() {
    let (engine, mut rx, sid) = setup(vec![
        vec![StreamEvent::ToolCall {
            call_id: "write".into(),
            name: "write_file".into(),
            input: json!({"path":"blocked","content":"no"}),
        }],
        response("new"),
    ])
    .await;
    let send = json!({"sessionId":sid,"content":"write"});
    engine.dispatch("2", "message.send", send.clone()).await;
    until(&mut rx, "permission.requested").await;
    assert_eq!(
        engine
            .dispatch("3", "message.send", send.clone())
            .await
            .error
            .unwrap()
            .code,
        "turn_active"
    );
    engine
        .dispatch("4", "turn.abort", json!({"sessionId":sid}))
        .await;
    until(&mut rx, "turn.aborted").await;
    engine
        .dispatch("5", "turn.abort", json!({"sessionId":sid}))
        .await;
    engine.dispatch("6", "message.send", send).await;
    until(&mut rx, "turn.started").await;
    until(&mut rx, "turn.completed").await;
    assert!(!engine.home_dir.join("blocked").exists());
    assert_eq!(
        engine
            .storage
            .lock()
            .unwrap()
            .get_session_metrics(&sid)
            .unwrap()
            .aborts,
        1
    );
    std::fs::remove_dir_all(engine.home_dir).unwrap();
}

#[tokio::test]
async fn rolling_summary_is_reused_and_never_rewrites_the_transcript() {
    for fail in [false, true] {
        let turns = if fail {
            vec![
                vec![StreamEvent::Error("summary failed".into())],
                response("fallback"),
            ]
        } else {
            vec![
                response("first"),
                response("second"),
                response("answer"),
                response("next"),
            ]
        };
        let (engine, mut rx, sid) = setup(turns).await;
        {
            let mut db = engine.storage.lock().unwrap();
            for i in 0..10 {
                db.append_message(&Message {
                    id: i.to_string(),
                    session_id: sid.clone(),
                    role: Role::User,
                    content: vec![ContentBlock::Text {
                        text: "x".repeat(36_000),
                    }],
                    usage: None,
                    created_at: format!("2000-01-{i:02}"),
                })
                .unwrap();
            }
        }
        for _ in 0..if fail { 1 } else { 2 } {
            engine
                .dispatch(
                    "2",
                    "message.send",
                    json!({"sessionId":sid,"content":"continue"}),
                )
                .await;
            until(&mut rx, "turn.completed").await;
        }
        let db = engine.storage.lock().unwrap();
        let messages = db.list_messages(&sid).unwrap();
        assert_eq!(messages.len(), if fail { 12 } else { 14 });
        assert_eq!(
            json!(messages.last().unwrap())["content"][0]["text"],
            if fail { "fallback" } else { "next" }
        );
        assert_eq!(
            db.get_session_metrics(&sid).unwrap().compactions,
            if fail { 0 } else { 2 }
        );
        if fail {
            assert!(db.get_summary(&sid).unwrap().is_none());
        } else {
            assert_eq!(db.get_summary(&sid).unwrap().unwrap().summary, "second");
        }
        std::fs::remove_dir_all(&engine.home_dir).unwrap();
    }
}

#[tokio::test]
#[ignore = "requires the compiled TypeScript reference server (pnpm build)"]
async fn reference_server_elicitation() {
    let (engine, mut rx, sid) = setup(vec![
        vec![StreamEvent::ToolCall {
            call_id: "confirm".into(),
            name: "mcp__demo__confirm".into(),
            input: json!({}),
        }],
        response("done"),
    ])
    .await;
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../servers/demo/dist/index.js");
    let config = serde_json::from_value(json!({"command":"node","args":[path]})).unwrap();
    let status = engine
        .mcp
        .lock()
        .await
        .add_server("demo".into(), config)
        .await
        .unwrap();
    assert_eq!(status.tool_count, 4, "{status:?}");
    engine
        .storage
        .lock()
        .unwrap()
        .set_session_mcp_server(&sid, "demo", true, None)
        .unwrap();
    engine
        .dispatch(
            "1",
            "message.send",
            json!({"sessionId":sid,"content":"confirm"}),
        )
        .await;
    let events = async {
        let mut asked = false;
        loop {
            let event = rx.recv().await.unwrap();
            match event.event.as_str() {
                "permission.requested" => {
                    let id = &event.params["request"]["requestId"];
                    let answer = engine
                        .dispatch(
                            "2",
                            "permission.respond",
                            json!({"requestId":id,"decision":"allow"}),
                        )
                        .await;
                    assert!(answer.error.is_none());
                }
                "mcp.elicitation.requested" => {
                    let id = &event.params["request"]["requestId"];
                    assert_eq!(event.params["request"]["server"], "demo");
                    let answer = engine
                        .dispatch(
                            "3",
                            "mcp.elicitation.respond",
                            json!({"requestId":id,"action":"accept","content":{"confirm":true}}),
                        )
                        .await;
                    assert!(answer.error.is_none());
                    asked = true;
                }
                "turn.completed" => break,
                _ => {}
            }
        }
        let history = engine.storage.lock().unwrap().list_messages(&sid).unwrap();
        assert_eq!(
            json!(history[2])["content"][0]["content"],
            "Confirmed by the user."
        );
        assert!(asked);
    };
    tokio::time::timeout(Duration::from_secs(5), events)
        .await
        .unwrap();
    engine.shutdown().await;
    std::fs::remove_dir_all(engine.home_dir).unwrap();
}

#[tokio::test]
async fn btw_requires_permission_and_stays_isolated() {
    let (engine, mut rx, sid) = setup(vec![
        vec![StreamEvent::ToolCall {
            call_id: "write".into(),
            name: "write_file".into(),
            input: json!({"path":"blocked","content":"no"}),
        }],
        response("done"),
    ])
    .await;
    let thread = engine
        .dispatch("1", "btw.create", json!({"sessionId":sid,"mode":"aside"}))
        .await
        .result
        .unwrap();
    engine
        .dispatch(
            "2",
            "btw.send",
            json!({"threadId":thread["id"],"content":"write"}),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let ev = rx.recv().await.unwrap();
            if ev.event == "permission.requested" {
                let req = &ev.params["request"];
                assert_eq!(req["threadId"], thread["id"]);
                engine
                    .dispatch(
                        "3",
                        "permission.respond",
                        json!({"requestId":req["requestId"],"decision":"deny"}),
                    )
                    .await;
            }
            if ev.event == "btw.turn.completed" {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(!engine.home_dir.join("blocked").exists());
    let db = engine.storage.lock().unwrap();
    assert!(db.list_messages(&sid).unwrap().is_empty());
    assert_eq!(db.get_session_metrics(&sid).unwrap().permission_denials, 1);
    std::fs::remove_dir_all(&engine.home_dir).unwrap();
}

struct TransientFailure {
    partial: bool,
    calls: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl jd_providers::LlmProvider for TransientFailure {
    fn id(&self) -> &'static str {
        "test"
    }
    async fn list_models(&self, _: &str) -> jd_providers::Result<Vec<jd_contracts::ModelInfo>> {
        Ok(vec![])
    }
    async fn stream(
        &self,
        req: jd_providers::StreamRequest,
        tx: mpsc::Sender<StreamEvent>,
        _: tokio_util::sync::CancellationToken,
    ) -> jd_providers::Result<()> {
        assert!(req.system.contains("keep this goal"));
        if self
            .calls
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            == 0
        {
            if self.partial {
                tx.send(StreamEvent::TextDelta("partial".into()))
                    .await
                    .unwrap();
            }
            return Err(jd_providers::ProviderError::Api {
                status: 429,
                message: "try again".into(),
            });
        }
        for ev in response("ok") {
            tx.send(ev).await.unwrap();
        }
        Ok(())
    }
}

#[tokio::test]
async fn retry_only_before_output_and_include_task_state() {
    for partial in [false, true] {
        let (engine, mut rx, sid) = setup(vec![]).await;
        let engine = engine.with_provider(Arc::new(TransientFailure {
            partial,
            calls: Default::default(),
        }));
        engine
            .dispatch(
                "state",
                "session.taskState.set",
                json!({"sessionId":sid,"taskState":{"goals":["keep this goal"]}}),
            )
            .await;
        engine
            .dispatch(
                "turn",
                "message.send",
                json!({"sessionId":sid,"content":"go"}),
            )
            .await;
        until(&mut rx, "turn.completed").await;
        let db = engine.storage.lock().unwrap();
        assert_eq!(
            db.get_session_metrics(&sid).unwrap().retries,
            if partial { 0 } else { 1 }
        );
        assert_eq!(
            json!(db.list_messages(&sid).unwrap()[1])["content"][0]["text"],
            if partial { "partial" } else { "ok" }
        );
        std::fs::remove_dir_all(&engine.home_dir).unwrap();
    }
}

#[test]
fn invalid_legacy_database_never_creates_a_replacement() {
    let tmp = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&tmp).unwrap();
    std::fs::write(tmp.join("db.sqlite"), b"invalid").unwrap();
    assert!(CoreEngine::open(tmp.clone(), String::new(), mpsc::unbounded_channel().0).is_err());
    assert!(!tmp.join("jd-harness.db").exists());
    assert_eq!(std::fs::read(tmp.join("db.sqlite")).unwrap(), b"invalid");
    std::fs::remove_dir_all(tmp).unwrap();
}

#[tokio::test]
async fn settings_preserve_unrelated_fields_and_reject_corrupt_writes() {
    let tmp = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&tmp).unwrap();
    let path = tmp.join("config.json");
    std::fs::write(&path,json!({"provider":"openai","extra":true,"mcpServers":{"invalid":null,"good":{"command":"demo"}}}).to_string()).unwrap();
    let engine = CoreEngine::open(tmp.clone(), String::new(), mpsc::unbounded_channel().0).unwrap();
    assert_eq!(engine.config_snapshot().model, "gpt-5");
    assert_eq!(engine.config_snapshot().mcp_servers.len(), 1);
    assert!(
        engine
            .dispatch("1", "config.setModel", json!({"model":"changed"}))
            .await
            .error
            .is_none()
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["extra"], true);
    assert_eq!(saved["model"], "changed");
    assert!(saved["mcpServers"].get("invalid").is_some());
    std::fs::write(&path, "{").unwrap();
    assert!(
        engine
            .dispatch("2", "config.setModel", json!({"model":"ignored"}))
            .await
            .error
            .is_some()
    );
    assert_eq!(engine.config_snapshot().model, "changed");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{");
    std::fs::remove_dir_all(tmp).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn search_skips_directory_file_and_cyclic_symlinks() {
    use std::{fs, os::unix::fs::symlink};
    let tmp = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let root = tmp.join("project");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("local.txt"), "match local").unwrap();
    fs::write(tmp.join("outside.txt"), "match external").unwrap();
    symlink(tmp.join("outside.txt"), root.join("linked.txt")).unwrap();
    symlink(&tmp, root.join("external")).unwrap();
    symlink(&root, root.join("loop")).unwrap();
    symlink(tmp.join("absent.txt"), root.join("dangling")).unwrap();
    symlink("cycle", root.join("cycle")).unwrap();
    let wd = root.to_str().unwrap();
    for (name, pattern) in [("glob", "*"), ("grep", "match")] {
        let result = tools::execute_native_tool(wd, name, &json!({"pattern":pattern})).await;
        assert!(!result.is_error);
        assert!(result.content.contains("local.txt"));
        assert_eq!(result.content.lines().count(), 1);
        for path in ["external", "linked.txt", "dangling", "cycle"] {
            let result =
                tools::execute_native_tool(wd, name, &json!({"path":path,"pattern":pattern})).await;
            assert!(result.is_error);
        }
    }
    fs::remove_dir_all(tmp).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn abort_stops_background_shell_workers() {
    let (engine, mut rx, sid) = setup(vec![vec![StreamEvent::ToolCall {
        call_id: "worker".into(),
        name: "bash".into(),
        input: json!({"command":"(touch ready && sleep 0.6 && touch late) & wait"}),
    }]])
    .await;
    engine
        .dispatch("auto", "config.setPermissionMode", json!({"mode":"auto"}))
        .await;
    engine
        .dispatch(
            "start",
            "message.send",
            json!({"sessionId":sid,"content":"run"}),
        )
        .await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !engine.home_dir.join("ready").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    engine
        .dispatch("stop", "turn.abort", json!({"sessionId":sid}))
        .await;
    until(&mut rx, "turn.aborted").await;
    tokio::time::sleep(Duration::from_millis(850)).await;
    assert!(!engine.home_dir.join("late").exists());
    std::fs::remove_dir_all(engine.home_dir).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn shell_timeout_stops_background_workers() {
    let tmp = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&tmp).unwrap();
    let result = tools::execute_native_tool(
        tmp.to_str().unwrap(),
        "bash",
        &json!({"command":"(sleep 0.4 && touch late) & wait","timeoutMs":100}),
    )
    .await;
    assert!(result.is_error && result.content.contains("timed out after 100ms"));
    tokio::time::sleep(Duration::from_millis(550)).await;
    assert!(!tmp.join("late").exists());
    std::fs::remove_dir_all(tmp).unwrap();
}

mod opencode;
