//! JS bindings for `packages/core/src/context.ts`: generated from the signatures in `port.rs` by rust-anything.
//! Regenerate with `rust-anything refresh` after changing them.

use napi_derive::napi;

pub mod js;
pub mod port;
pub mod wire;

#[allow(unused_imports)]
use serde_json::Value;
pub mod utf16;

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

#[allow(dead_code)]
fn run<T>(f: impl FnOnce() -> Result<T, String>) -> napi::Result<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(result) => result.map_err(napi::Error::from_reason),
        Err(payload) => Err(napi::Error::from_reason(format!(
            "Rust panic: {}",
            panic_message(&*payload)
        ))),
    }
}

/// `estimateTokens`.
#[napi(js_name = "estimateTokens")]
pub fn estimate_tokens(text: String) -> napi::Result<f64> {
    run(move || {
        let out = port::estimate_tokens(text)?;
        Ok(out)
    })
}

/// `estimateToolSchemaMetrics`.
#[napi(js_name = "estimateToolSchemaMetrics")]
pub fn estimate_tool_schema_metrics(schema: String) -> napi::Result<String> {
    run(move || {
        let schema = crate::js::from_json(&schema)?;
        let out = port::estimate_tool_schema_metrics(schema)?;
        crate::js::to_json(&out)
    })
}

/// `historyTokenCount`.
#[napi(js_name = "historyTokenCount")]
pub fn history_token_count(history: String) -> napi::Result<f64> {
    run(move || {
        let history = crate::js::from_json(&history)?;
        let out = port::history_token_count(history)?;
        Ok(out)
    })
}

/// `splitForCompaction`.
#[napi(js_name = "splitForCompaction")]
pub fn split_for_compaction(history: String, max_context_tokens: f64) -> napi::Result<String> {
    run(move || {
        let history = crate::js::from_json(&history)?;
        let out = port::split_for_compaction(history, max_context_tokens)?;
        crate::js::to_json(&out)
    })
}

/// `buildProviderMessages`.
#[napi(js_name = "buildProviderMessages")]
pub fn build_provider_messages(history: String, max_context_tokens: f64) -> napi::Result<String> {
    run(move || {
        let history = crate::js::from_json(&history)?;
        let out = port::build_provider_messages(history, max_context_tokens)?;
        crate::js::to_json(&out)
    })
}

/// `buildSystemPrompt`.
#[napi(js_name = "buildSystemPrompt")]
pub fn build_system_prompt(
    workdir: String,
    tool_names: Vec<String>,
    now: String,
) -> napi::Result<String> {
    run(move || {
        let out = port::build_system_prompt(workdir, tool_names, now)?;
        Ok(out)
    })
}

/// `buildContextReport`.
#[napi(js_name = "buildContextReport")]
pub fn build_context_report(input: String) -> napi::Result<String> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::build_context_report(input)?;
        crate::js::to_json(&out)
    })
}

/// `formatContextReport`.
#[napi(js_name = "formatContextReport")]
pub fn format_context_report(report: String) -> napi::Result<String> {
    run(move || {
        let report = crate::js::from_json(&report)?;
        let out = port::format_context_report(report)?;
        Ok(out)
    })
}

// ---- the binary wire ------------------------------------------------------------------------

type WireBuffers = (
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint32Array,
);

thread_local! {
    static WIRE: std::cell::RefCell<Option<WireBuffers>> = const { std::cell::RefCell::new(None) };
    static PENDING: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static SCRATCH: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Registers the argument, result and argument-length buffers `index.cjs` uses.
#[napi(js_name = "rustAnythingWireInit")]
pub fn rust_anything_wire_init(
    input: napi::bindgen_prelude::Uint8Array,
    output: napi::bindgen_prelude::Uint8Array,
    mut len: napi::bindgen_prelude::Uint32Array,
) {
    WIRE.with(|w| {
        let mut w = w.borrow_mut();
        if let Some((_, _, old)) = w.as_mut() {
            // SAFETY: the call is synchronous; JS does not touch `wLen` until it returns.
            let old = unsafe { old.as_mut() };
            if let Some(owner) = old.get_mut(1) {
                *owner = 0;
            }
        }
        // SAFETY: the call is synchronous; JS does not touch `wLen` until it returns.
        if let Some(owner) = unsafe { len.as_mut() }.get_mut(1) {
            *owner = 1;
        }
        *w = Some((input, output, len));
    });
}

/// Copies a result that did not fit into the (now larger) result buffer.
#[napi(js_name = "rustAnythingWireFlush")]
pub fn rust_anything_wire_flush() -> f64 {
    let bytes = PENDING.with(|p| std::mem::take(&mut *p.borrow_mut()));
    WIRE.with(|w| {
        let mut w = w.borrow_mut();
        let Some((_, output, _)) = w.as_mut() else {
            return -1.0;
        };
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = bytes.len().min(out.len());
        out[..n].copy_from_slice(&bytes[..n]);
        n as f64
    })
}

/// Reads the argument bytes (`wLen[0]` of them), runs `f`, and writes its result; a negative
/// return is the size of a result that did not fit, kept for `rustAnythingWireFlush`.
fn wire_io(
    f: impl FnOnce(&mut wire::Reader, &mut wire::Writer) -> Result<(), String>,
) -> napi::Result<f64> {
    WIRE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let Some((input, output, len)) = guard.as_mut() else {
            return Err(napi::Error::from_reason(
                "rust-anything: the wire buffers are not registered",
            ));
        };
        let len = (len.first().copied().unwrap_or(0) as usize).min(input.len());
        let mut w = wire::Writer(SCRATCH.with(|s| std::mem::take(&mut *s.borrow_mut())));
        w.0.clear();
        let result = run(|| f(&mut wire::Reader::new(&input[..len]), &mut w));
        let keep = |w: wire::Writer| SCRATCH.with(|s| *s.borrow_mut() = w.0);
        match result {
            // A result of another shape than the TS type: JS runs the call through JSON.
            Err(e) if e.reason.starts_with(wire::MISMATCH) => {
                keep(w);
                return Ok(f64::NAN);
            }
            Err(e) => {
                keep(w);
                let mut m = wire::Writer::default();
                m.string16(&e.reason);
                // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
                let out = unsafe { output.as_mut() };
                if m.0.len() > out.len() {
                    return Err(e);
                }
                out[..m.0.len()].copy_from_slice(&m.0);
                return Ok(f64::INFINITY);
            }
            Ok(()) => {}
        }
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = w.0.len();
        if n > out.len() {
            PENDING.with(|p| *p.borrow_mut() = w.0);
            return Ok(-(n as f64));
        }
        out[..n].copy_from_slice(&w.0);
        keep(w);
        Ok(n as f64)
    })
}

/// `estimateTokens` over the binary wire.
#[napi(js_name = "estimateTokensWire")]
pub fn estimate_tokens_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let text: String = r.string16()?;
        let out = &port::estimate_tokens(text)?;
        w.f64(*out);
        Ok(())
    })
}

static S_ESTIMATE_TOOL_SCHEMA_METRICS_0: wire::Schema = wire::Schema::Dyn;
static S_ESTIMATE_TOOL_SCHEMA_METRICS_OUT: wire::Schema =
    wire::Schema::Obj(&[("tokens", wire::Schema::Num), ("chars", wire::Schema::Num)]);

/// `estimateToolSchemaMetrics` over the binary wire.
#[napi(js_name = "estimateToolSchemaMetricsWire")]
pub fn estimate_tool_schema_metrics_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let schema: serde_json::Value = wire::read_value(r, &S_ESTIMATE_TOOL_SCHEMA_METRICS_0)?;
        let out = &port::estimate_tool_schema_metrics(schema)?;
        wire::write_value(w, out, &S_ESTIMATE_TOOL_SCHEMA_METRICS_OUT)?;
        Ok(())
    })
}

static S_HISTORY_TOKEN_COUNT_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("id", wire::Schema::Str16),
    ("sessionId", wire::Schema::Str16),
    ("role", wire::Schema::Str16),
    ("content", wire::Schema::List(&wire::Schema::Dyn)),
    ("createdAt", wire::Schema::Str16),
    (
        "usage",
        wire::Schema::OptJs(&wire::Schema::Obj(&[
            ("inputTokens", wire::Schema::Num),
            ("outputTokens", wire::Schema::Num),
        ])),
    ),
]));

/// `historyTokenCount` over the binary wire.
#[napi(js_name = "historyTokenCountWire")]
pub fn history_token_count_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let history: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_HISTORY_TOKEN_COUNT_0.inner()))?;
        let out = &port::history_token_count(history)?;
        w.f64(*out);
        Ok(())
    })
}

static S_SPLIT_FOR_COMPACTION_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("id", wire::Schema::Str16),
    ("sessionId", wire::Schema::Str16),
    ("role", wire::Schema::Str16),
    ("content", wire::Schema::List(&wire::Schema::Dyn)),
    ("createdAt", wire::Schema::Str16),
    (
        "usage",
        wire::Schema::OptJs(&wire::Schema::Obj(&[
            ("inputTokens", wire::Schema::Num),
            ("outputTokens", wire::Schema::Num),
        ])),
    ),
]));
static S_SPLIT_FOR_COMPACTION_OUT: wire::Schema = wire::Schema::Obj(&[
    ("needed", wire::Schema::Bool),
    (
        "head",
        wire::Schema::List(&wire::Schema::Obj(&[
            ("id", wire::Schema::Str16),
            ("sessionId", wire::Schema::Str16),
            ("role", wire::Schema::Str16),
            ("content", wire::Schema::List(&wire::Schema::Dyn)),
            ("createdAt", wire::Schema::Str16),
            ("usage", wire::Schema::Dyn),
        ])),
    ),
    (
        "tail",
        wire::Schema::List(&wire::Schema::Obj(&[
            ("id", wire::Schema::Str16),
            ("sessionId", wire::Schema::Str16),
            ("role", wire::Schema::Str16),
            ("content", wire::Schema::List(&wire::Schema::Dyn)),
            ("createdAt", wire::Schema::Str16),
            ("usage", wire::Schema::Dyn),
        ])),
    ),
]);

/// `splitForCompaction` over the binary wire.
#[napi(js_name = "splitForCompactionWire")]
pub fn split_for_compaction_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let history: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_SPLIT_FOR_COMPACTION_0.inner()))?;
        let max_context_tokens: f64 = r.f64()?;
        let out = &port::split_for_compaction(history, max_context_tokens)?;
        wire::write_value(w, out, &S_SPLIT_FOR_COMPACTION_OUT)?;
        Ok(())
    })
}

static S_BUILD_PROVIDER_MESSAGES_0: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("id", wire::Schema::Str16),
    ("sessionId", wire::Schema::Str16),
    ("role", wire::Schema::Str16),
    ("content", wire::Schema::List(&wire::Schema::Dyn)),
    ("createdAt", wire::Schema::Str16),
    (
        "usage",
        wire::Schema::OptJs(&wire::Schema::Obj(&[
            ("inputTokens", wire::Schema::Num),
            ("outputTokens", wire::Schema::Num),
        ])),
    ),
]));
static S_BUILD_PROVIDER_MESSAGES_OUT: wire::Schema = wire::Schema::List(&wire::Schema::Obj(&[
    ("role", wire::Schema::Str16),
    ("content", wire::Schema::List(&wire::Schema::Dyn)),
]));

/// `buildProviderMessages` over the binary wire.
#[napi(js_name = "buildProviderMessagesWire")]
pub fn build_provider_messages_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let history: Vec<serde_json::Value> =
            r.list(|r| wire::read_value(r, S_BUILD_PROVIDER_MESSAGES_0.inner()))?;
        let max_context_tokens: f64 = r.f64()?;
        let out = &port::build_provider_messages(history, max_context_tokens)?;
        w.tag(1);
        w.count(out.len());
        for x0 in out.iter() {
            wire::write_value(w, x0, S_BUILD_PROVIDER_MESSAGES_OUT.inner())?;
        }
        Ok(())
    })
}

/// `buildSystemPrompt` over the binary wire.
#[napi(js_name = "buildSystemPromptWire")]
pub fn build_system_prompt_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let workdir: String = r.string16()?;
        let tool_names: Vec<String> = r.list(|r| r.string16())?;
        let now: String = r.string16()?;
        let out = &port::build_system_prompt(workdir, tool_names, now)?;
        w.string16(out);
        Ok(())
    })
}

static S_BUILD_CONTEXT_REPORT_0: wire::Schema = wire::Schema::Dyn;
static S_BUILD_CONTEXT_REPORT_OUT: wire::Schema = wire::Schema::Obj(&[
    ("sessionId", wire::Schema::Str16),
    ("step", wire::Schema::Num),
    ("model", wire::Schema::Str16),
    ("maxContextTokens", wire::Schema::Num),
    ("totalTokens", wire::Schema::Num),
    (
        "categories",
        wire::Schema::Obj(&[
            (
                "systemInstructions",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "nativeSchemas",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "mcpSchemas",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "activeSkills",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "history",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "toolResults",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
            (
                "retrievedTaskState",
                wire::Schema::Obj(&[
                    ("tokens", wire::Schema::Num),
                    ("chars", wire::Schema::Num),
                    ("count", wire::Schema::Num),
                ]),
            ),
        ]),
    ),
    ("nativeTools", wire::Schema::List(&wire::Schema::Str16)),
    ("mcpTools", wire::Schema::List(&wire::Schema::Str16)),
]);

/// `buildContextReport` over the binary wire.
#[napi(js_name = "buildContextReportWire")]
pub fn build_context_report_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_BUILD_CONTEXT_REPORT_0)?;
        let out = &port::build_context_report(input)?;
        wire::write_value(w, out, &S_BUILD_CONTEXT_REPORT_OUT)?;
        Ok(())
    })
}

static S_FORMAT_CONTEXT_REPORT_0: wire::Schema = wire::Schema::Dyn;

/// `formatContextReport` over the binary wire.
#[napi(js_name = "formatContextReportWire")]
pub fn format_context_report_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let report: serde_json::Value = wire::read_value(r, &S_FORMAT_CONTEXT_REPORT_0)?;
        let out = &port::format_context_report(report)?;
        w.string16(out);
        Ok(())
    })
}
