//! Tauri 2 IPC bridge for Leptos CSR (WASM).

#![forbid(unsafe_code)]

use serde_json::Value;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = ["window", "__TAURI__", "core"], catch)]
    async fn invoke(cmd: &str, args: JsValue) -> Result<JsValue, JsValue>;
}

/// Invoke a `jd-core` RPC method via Tauri's `core_request` command.
pub async fn core_call(method: &str, params: Value) -> Result<Value, String> {
    let payload = serde_json::json!({
        "method": method,
        "params": params,
    });
    let js_args = serde_wasm_bindgen::to_value(&payload).map_err(|e| e.to_string())?;
    let res = invoke("core_request", js_args)
        .await
        .map_err(|e| format!("{e:?}"))?;
    serde_wasm_bindgen::from_value(res).map_err(|e| e.to_string())
}
