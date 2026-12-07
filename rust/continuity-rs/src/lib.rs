//! JS bindings for `packages/core/src/continuity.ts`: generated from the signatures in `port.rs` by rust-anything.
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

/// `normalizeTaskState`.
#[napi(js_name = "normalizeTaskState")]
pub fn normalize_task_state(input: String, now: String) -> napi::Result<String> {
    run(move || {
        let input = crate::js::from_json(&input)?;
        let out = port::normalize_task_state(input, now)?;
        crate::js::to_json(&out)
    })
}

/// `isTaskStateEmpty`.
#[napi(js_name = "isTaskStateEmpty")]
pub fn is_task_state_empty(state: String) -> napi::Result<bool> {
    run(move || {
        let state = crate::js::from_json(&state)?;
        let out = port::is_task_state_empty(state)?;
        Ok(out)
    })
}

/// `formatTaskStatePrompt`.
#[napi(js_name = "formatTaskStatePrompt")]
pub fn format_task_state_prompt(state: String) -> napi::Result<String> {
    run(move || {
        let state = crate::js::from_json(&state)?;
        let out = port::format_task_state_prompt(state)?;
        Ok(out)
    })
}

/// `formatArtifactReference`.
#[napi(js_name = "formatArtifactReference")]
pub fn format_artifact_reference(r#ref: String, preview: String) -> napi::Result<String> {
    run(move || {
        let r#ref = crate::js::from_json(&r#ref)?;
        let out = port::format_artifact_reference(r#ref, preview)?;
        Ok(out)
    })
}

/// `sliceArtifact`.
#[napi(js_name = "sliceArtifact")]
pub fn slice_artifact(r#ref: String, content: String, options: String) -> napi::Result<String> {
    run(move || {
        let r#ref = crate::js::from_json(&r#ref)?;
        let options = crate::js::from_json(&options)?;
        let out = port::slice_artifact(r#ref, content, options)?;
        crate::js::to_json(&out)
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

static S_NORMALIZE_TASK_STATE_0: wire::Schema = wire::Schema::Dyn;
static S_NORMALIZE_TASK_STATE_OUT: wire::Schema = wire::Schema::Obj(&[
    ("goals", wire::Schema::List(&wire::Schema::Str16)),
    ("constraints", wire::Schema::List(&wire::Schema::Str16)),
    ("decisions", wire::Schema::List(&wire::Schema::Str16)),
    ("relevantFiles", wire::Schema::List(&wire::Schema::Str16)),
    ("checks", wire::Schema::List(&wire::Schema::Str16)),
    ("openErrors", wire::Schema::List(&wire::Schema::Str16)),
    ("nextSteps", wire::Schema::List(&wire::Schema::Str16)),
    ("updatedAt", wire::Schema::Str16),
]);

/// `normalizeTaskState` over the binary wire.
#[napi(js_name = "normalizeTaskStateWire")]
pub fn normalize_task_state_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let input: serde_json::Value = wire::read_value(r, &S_NORMALIZE_TASK_STATE_0)?;
        let now: String = r.string16()?;
        let out = &port::normalize_task_state(input, now)?;
        wire::write_value(w, out, &S_NORMALIZE_TASK_STATE_OUT)?;
        Ok(())
    })
}

/// `isTaskStateEmpty` over the binary wire.
#[napi(js_name = "isTaskStateEmptyWire")]
pub fn is_task_state_empty_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let state: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::is_task_state_empty(state)?;
        w.bool(*out);
        Ok(())
    })
}

static S_FORMAT_TASK_STATE_PROMPT_0: wire::Schema = wire::Schema::Dyn;

/// `formatTaskStatePrompt` over the binary wire.
#[napi(js_name = "formatTaskStatePromptWire")]
pub fn format_task_state_prompt_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let state: serde_json::Value = wire::read_value(r, &S_FORMAT_TASK_STATE_PROMPT_0)?;
        let out = &port::format_task_state_prompt(state)?;
        w.string16(out);
        Ok(())
    })
}

static S_FORMAT_ARTIFACT_REFERENCE_0: wire::Schema = wire::Schema::Dyn;

/// `formatArtifactReference` over the binary wire.
#[napi(js_name = "formatArtifactReferenceWire")]
pub fn format_artifact_reference_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let r#ref: serde_json::Value = wire::read_value(r, &S_FORMAT_ARTIFACT_REFERENCE_0)?;
        let preview: String = r.string16()?;
        let out = &port::format_artifact_reference(r#ref, preview)?;
        w.string16(out);
        Ok(())
    })
}

static S_SLICE_ARTIFACT_0: wire::Schema = wire::Schema::Dyn;
static S_SLICE_ARTIFACT_OUT: wire::Schema = wire::Schema::Obj(&[
    ("id", wire::Schema::Str16),
    ("toolName", wire::Schema::Str16),
    ("totalChars", wire::Schema::Num),
    ("totalLines", wire::Schema::Num),
    ("offset", wire::Schema::Num),
    ("limit", wire::Schema::Num),
    ("content", wire::Schema::Str16),
    ("hasMore", wire::Schema::Bool),
]);

/// `sliceArtifact` over the binary wire.
#[napi(js_name = "sliceArtifactWire")]
pub fn slice_artifact_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let r#ref: serde_json::Value = wire::read_value(r, &S_SLICE_ARTIFACT_0)?;
        let content: String = r.string16()?;
        let options: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::slice_artifact(r#ref, content, options)?;
        wire::write_value(w, out, &S_SLICE_ARTIFACT_OUT)?;
        Ok(())
    })
}
