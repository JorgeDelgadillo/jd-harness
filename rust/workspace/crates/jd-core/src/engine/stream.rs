//! Shared streaming and retry policy for native and BTW requests.
use super::*;
use jd_providers::ProviderError;

#[derive(Default)]
pub(super) struct Reply {
    pub text: String,
    pub calls: Vec<(String, String, Value)>,
    pub usage: Option<Usage>,
    pub error: Option<String>,
}

fn transient(error: &ProviderError) -> bool {
    match error {
        ProviderError::Api { status, .. } => matches!(status, 429 | 500..=599),
        ProviderError::Http(e) => {
            e.is_connect()
                || e.is_timeout()
                || e.is_body()
                || e.status()
                    .is_some_and(|s| s.as_u16() == 429 || s.is_server_error())
        }
        _ => false,
    }
}

pub(super) async fn run(
    provider: &dyn LlmProvider,
    req: StreamRequest,
    cancel: &CancellationToken,
    on_delta: impl Fn(&str),
    on_retry: impl Fn(),
) -> Reply {
    let mut reply = Reply::default();
    for attempt in 0..=2 {
        let (tx, mut rx) = mpsc::channel(64);
        let collect = async {
            while let Some(ev) = rx.recv().await {
                match ev {
                    StreamEvent::TextDelta(d) => {
                        on_delta(&d);
                        reply.text.push_str(&d);
                    }
                    StreamEvent::ToolCall {
                        call_id,
                        name,
                        input,
                    } => reply.calls.push((call_id, name, input)),
                    StreamEvent::Done { usage } => reply.usage = Some(usage),
                    StreamEvent::Error(e) => reply.error = Some(e),
                }
            }
        };
        let attempt_result = tokio::select! {
            biased;
            _=cancel.cancelled()=>break,
            result=async{tokio::join!(provider.stream(req.clone(),tx,cancel.child_token()),collect)}=>result.0,
        };
        let Err(error) = attempt_result else { break };
        if attempt == 2
            || !transient(&error)
            || !reply.text.is_empty()
            || !reply.calls.is_empty()
            || reply.usage.is_some()
            || reply.error.is_some()
        {
            reply.error = Some(error.to_string());
            break;
        }
        tokio::select! {
            _=cancel.cancelled()=>break,
            _=tokio::time::sleep(Duration::from_millis(250 << attempt))=>on_retry(),
        }
    }
    if cancel.is_cancelled() || reply.error.is_some() {
        reply.calls.clear();
    }
    reply
}

pub(super) fn record_retry(
    storage: &Mutex<Storage>,
    sid: &str,
    events: &mpsc::UnboundedSender<CoreEvent>,
) {
    let db = storage.lock().unwrap_or_else(|e| e.into_inner());
    let _ = db.increment_session_metric(sid, "retries", &CoreEngine::now_iso());
    let _ = events.send(CoreEvent::new(
        "log",
        json!({"level":"warn","message":"Retrying provider request after a transient failure."}),
    ));
}
