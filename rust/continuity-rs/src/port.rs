//! The Rust port of `packages/core/src/continuity.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};
use std::collections::HashSet;

const MAX_LIST_ITEMS: usize = 20;
const MAX_ITEM_CHARS: usize = 240;
const DEFAULT_ARTIFACT_SLICE_CHARS: f64 = 4_000.0;
const MAX_ARTIFACT_SLICE_CHARS: f64 = 12_000.0;

fn is_nullish(v: &Value) -> bool {
    v.is_null() || js::is_undefined(v)
}

fn prop_access<'a>(obj: &'a Value, key: &str) -> Result<Option<&'a Value>, String> {
    if is_nullish(obj) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading '{key}')",
            if obj.is_null() { "null" } else { "undefined" }
        ));
    }
    Ok(obj.as_object().and_then(|m| m.get(key)))
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn js_to_string(v: &Value) -> String {
    if js::is_undefined(v) {
        return "undefined".to_owned();
    }
    if let Some(n) = js::as_number(v) {
        return js::number_to_string(n);
    }
    match v {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n
            .as_f64()
            .map(js::number_to_string)
            .unwrap_or_else(|| n.to_string()),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if is_nullish(item) {
                    String::new()
                } else {
                    js_to_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn collapse_ws(value: &str) -> String {
    let mut single = String::new();
    let mut in_ws = true;
    for ch in value.chars() {
        if ch.is_whitespace() || ch == '\u{feff}' {
            if !in_ws {
                single.push(' ');
                in_ws = true;
            }
        } else {
            single.push(ch);
            in_ws = false;
        }
    }
    if single.ends_with(' ') {
        single.pop();
    }
    single
}

fn normalize_list(val: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(items)) = val else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<Value> = Vec::new();
    for raw in items {
        let Value::String(s) = raw else {
            continue;
        };
        let cleaned = collapse_ws(s);
        if cleaned.is_empty() {
            continue;
        }
        let units = utf16::units(&cleaned);
        let clamped = if units.len() <= MAX_ITEM_CHARS {
            cleaned
        } else {
            format!("{}…", utf16::slice(&units, 0, MAX_ITEM_CHARS - 1))
        };
        if !seen.insert(clamped.clone()) {
            continue;
        }
        out.push(Value::String(clamped));
        if out.len() >= MAX_LIST_ITEMS {
            break;
        }
    }
    out
}

/// Port of `normalizeTaskState` (`packages/core/src/continuity.ts:28`).
pub fn normalize_task_state(input: Value, now: String) -> Result<Value, String> {
    let mut out = Map::with_capacity(8);
    for key in [
        "goals",
        "constraints",
        "decisions",
        "relevantFiles",
        "checks",
        "openErrors",
        "nextSteps",
    ] {
        let items = normalize_list(prop_access(&input, key)?);
        out.insert(key.to_owned(), Value::Array(items));
    }
    out.insert("updatedAt".to_owned(), Value::String(now));
    Ok(Value::Object(out))
}

fn prop_len_is_zero(state: &Value, key: &str) -> Result<bool, String> {
    let Some(v) = prop_access(state, key)? else {
        return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
    };
    if is_nullish(v) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading 'length')",
            if v.is_null() { "null" } else { "undefined" }
        ));
    }
    let len = match v {
        Value::Array(a) => a.len(),
        Value::String(s) => utf16::units(s).len(),
        _ => return Ok(false),
    };
    Ok(len == 0)
}

/// Port of `isTaskStateEmpty` (`packages/core/src/continuity.ts:44`).
pub fn is_task_state_empty(state: Option<Value>) -> Result<bool, String> {
    let Some(state) = state else {
        return Ok(true);
    };
    if is_nullish(&state)
        || state == Value::Bool(false)
        || state == Value::String(String::new())
        || state.as_f64() == Some(0.0)
    {
        return Ok(true);
    }
    for key in [
        "goals",
        "constraints",
        "decisions",
        "relevantFiles",
        "checks",
        "openErrors",
        "nextSteps",
    ] {
        if !prop_len_is_zero(&state, key)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Port of `formatTaskStatePrompt` (`packages/core/src/continuity.ts:57`).
pub fn format_task_state_prompt(state: Value) -> Result<String, String> {
    let sections = [
        ("Goals", "goals"),
        ("Constraints", "constraints"),
        ("Decisions", "decisions"),
        ("Relevant files", "relevantFiles"),
        ("Checks", "checks"),
        ("Open errors", "openErrors"),
        ("Next steps", "nextSteps"),
    ];
    let mut lines = vec!["## Structured task state".to_owned()];
    for (heading, key) in sections {
        let Some(v) = prop_access(&state, key)? else {
            return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
        };
        if is_nullish(v) {
            return Err(format!(
                "TypeError: Cannot read properties of {} (reading 'length')",
                if v.is_null() { "null" } else { "undefined" }
            ));
        }
        let Some(Value::Array(items)) = Some(v) else {
            continue;
        };
        if items.is_empty() {
            continue;
        }
        lines.push(format!("### {heading}"));
        for item in items {
            lines.push(format!("- {}", js_to_string(item)));
        }
    }
    if lines.len() > 1 {
        Ok(lines.join("\n"))
    } else {
        Ok(String::new())
    }
}

/// Port of `formatArtifactReference` (`packages/core/src/continuity.ts:75`).
pub fn format_artifact_reference(r#ref: Value, preview: String) -> Result<String, String> {
    let id = prop_access(&r#ref, "id")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let tool_name = prop_access(&r#ref, "toolName")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let total_chars = prop_access(&r#ref, "totalChars")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let total_lines = prop_access(&r#ref, "totalLines")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    Ok(format!(
        "{preview}\n[artifact id={id} tool={tool_name} total_chars={total_chars} total_lines={total_lines} — inspect selectively with read_artifact]"
    ))
}

fn opt_num(v: Option<&Value>, default: f64) -> f64 {
    match v {
        None => default,
        Some(val) if is_nullish(val) => default,
        Some(val) => val
            .as_f64()
            .or_else(|| js::as_number(val))
            .unwrap_or(f64::NAN),
    }
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_positive() || b.is_sign_positive() {
            0.0
        } else {
            -0.0
        }
    } else if a > b {
        a
    } else {
        b
    }
}

fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

/// Port of `sliceArtifact` (`packages/core/src/continuity.ts:79`).
pub fn slice_artifact(
    r#ref: Value,
    content: String,
    options: Option<Value>,
) -> Result<Value, String> {
    let opt_obj = options.as_ref().filter(|v| !is_nullish(v));
    let raw_offset = opt_num(opt_obj.and_then(|o| o.as_object()?.get("offset")), 0.0);
    let offset_f = js_max(0.0, raw_offset.floor());
    let raw_limit = opt_num(
        opt_obj.and_then(|o| o.as_object()?.get("limit")),
        DEFAULT_ARTIFACT_SLICE_CHARS,
    );
    let limit_f = js_max(1.0, js_min(MAX_ARTIFACT_SLICE_CHARS, raw_limit.floor()));

    let query_opt = opt_obj.and_then(|o| o.as_object()?.get("query"));
    let query_trimmed: Option<String> = match query_opt {
        None => None,
        Some(v) if is_nullish(v) => None,
        Some(Value::String(s)) => Some(js_trim(s).to_owned()),
        Some(_) => return Err("TypeError: options.query.trim is not a function".into()),
    };

    let source = if let Some(q) = query_trimmed.as_deref()
        && !q.is_empty()
    {
        let lower = q.to_lowercase();
        let matched: Vec<String> = content
            .split('\n')
            .enumerate()
            .filter(|(_, line)| line.to_lowercase().contains(&lower))
            .map(|(idx, line)| format!("L{}: {line}", idx + 1))
            .collect();
        if matched.is_empty() {
            format!("(no lines matching \"{q}\")")
        } else {
            matched.join("\n")
        }
    } else {
        content
    };

    let src_units = utf16::units(&source);
    let src_len = src_units.len();
    let start = if offset_f.is_nan() || offset_f <= 0.0 {
        0
    } else if offset_f >= src_len as f64 {
        src_len
    } else {
        offset_f as usize
    };
    let end_f = offset_f + limit_f;
    let end = if end_f.is_nan() || end_f <= 0.0 {
        0
    } else if end_f >= src_len as f64 {
        src_len
    } else {
        end_f as usize
    };
    let slice_units = if start < end {
        utf16::slice_units(&src_units, start, end)
    } else {
        &[]
    };
    let has_more = (offset_f + slice_units.len() as f64) < (src_len as f64);

    let mut out = Map::with_capacity(8);
    out.insert(
        "id".to_owned(),
        prop_access(&r#ref, "id")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "toolName".to_owned(),
        prop_access(&r#ref, "toolName")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "totalChars".to_owned(),
        prop_access(&r#ref, "totalChars")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "totalLines".to_owned(),
        prop_access(&r#ref, "totalLines")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert("offset".to_owned(), js::number(offset_f));
    out.insert("limit".to_owned(), js::number(limit_f));
    out.insert("content".to_owned(), js::utf16_string(slice_units));
    out.insert("hasMore".to_owned(), Value::Bool(has_more));
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_and_formats_task_state() {
        let state = normalize_task_state(
            json!({"goals": ["  Ship Rust  ", "Ship Rust", ""]}),
            "2026-12-07".into(),
        )
        .unwrap();
        assert!(!is_task_state_empty(Some(state.clone())).unwrap());
        let prompt = format_task_state_prompt(state).unwrap();
        assert!(prompt.contains("### Goals\n- Ship Rust"));
    }

    #[test]
    fn slices_artifacts_with_query() {
        let r = json!({"id": "a1", "toolName": "bash", "totalChars": 20, "totalLines": 2});
        let s = slice_artifact(
            r,
            "alpha\nbeta error\n".into(),
            Some(json!({"query": "ERROR"})),
        )
        .unwrap();
        assert_eq!(s["content"], json!("L2: beta error"));
        assert_eq!(s["hasMore"], json!(false));
    }
}
