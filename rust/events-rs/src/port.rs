//! The Rust port of `packages/opencode/src/events.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn prop<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    obj.as_object().and_then(|m| m.get(key))
}

fn is_nullish(v: &Value) -> bool {
    v.is_null() || js::is_undefined(v)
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

fn str_or(data: &Value, key: &str, default: &str) -> String {
    match prop(data, key) {
        None => default.to_owned(),
        Some(v) if is_nullish(v) => default.to_owned(),
        Some(v) => js_to_string(v),
    }
}

fn js_to_number_str(raw: &str) -> f64 {
    let s = js_trim(raw);
    if s.is_empty() {
        return 0.0;
    }
    if s == "Infinity" || s == "+Infinity" {
        return f64::INFINITY;
    }
    if s == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    s.parse::<f64>().unwrap_or(f64::NAN)
}

fn js_to_number(v: &Value) -> f64 {
    if js::is_undefined(v) {
        return f64::NAN;
    }
    if let Some(n) = js::as_number(v) {
        return n;
    }
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_to_number_str(s),
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [one] if is_nullish(one) => 0.0,
            [one] => js_to_number(one),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

fn num_or_zero(v: Option<&Value>) -> Value {
    let n = match v {
        None => 0.0,
        Some(val) if is_nullish(val) => 0.0,
        Some(val) => js_to_number(val),
    };
    js::number(n)
}

fn clean_for_json(v: &Value) -> Value {
    if let Some(n) = js::as_number(v) {
        return if n.is_finite() {
            serde_json::Number::from_f64(n)
                .map(Value::Number)
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
    }
    match v {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|x| {
                    if js::is_undefined(x) {
                        Value::Null
                    } else {
                        clean_for_json(x)
                    }
                })
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, val) in map {
                if !js::is_undefined(val) {
                    out.insert(k.clone(), clean_for_json(val));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn text_of_content(content: Option<&Value>) -> String {
    let Some(Value::Array(parts)) = content else {
        return String::new();
    };
    let mut out = Vec::new();
    for part in parts {
        if !part.is_object() {
            continue;
        }
        let kind = prop(part, "type").and_then(Value::as_str);
        let text = match kind {
            Some("text") => str_or(part, "text", ""),
            Some("file") => {
                let label = match prop(part, "name") {
                    Some(v) if !is_nullish(v) => js_to_string(v),
                    _ => str_or(part, "uri", "attachment"),
                };
                format!("[file: {label}]")
            }
            _ => String::new(),
        };
        if !text.is_empty() {
            out.push(text);
        }
    }
    out.join("\n")
}

fn error_text(error: Option<&Value>) -> String {
    let Some(err) = error else {
        return String::new();
    };
    if let Value::String(s) = err {
        return js_trim(s).to_owned();
    }
    if is_nullish(err) {
        return String::new();
    }
    if !err.is_object() && !err.is_array() {
        return js_to_string(err);
    }
    if err.is_object() {
        for key in [
            "description",
            "message",
            "detail",
            "reason",
            "error",
            "type",
            "code",
        ] {
            if let Some(Value::String(s)) = prop(err, key) {
                let trimmed = js_trim(s);
                if !trimmed.is_empty() {
                    return trimmed.to_owned();
                }
            }
        }
        for key in ["data", "cause", "metadata"] {
            if let Some(nested) = prop(err, key)
                && (nested.is_object() || nested.is_array())
            {
                let text = error_text(Some(nested));
                if !text.is_empty() {
                    return text;
                }
            }
        }
    }
    let cleaned = clean_for_json(err);
    if let Ok(json) = serde_json::to_string(&cleaned) {
        let units = utf16::units(&json);
        if units.len() > 2 {
            return utf16::slice(&units, 0, units.len().min(1500));
        }
    }
    String::new()
}

fn obj(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = Map::with_capacity(pairs.len());
    for (k, v) in pairs {
        map.insert(k.to_owned(), v);
    }
    Value::Object(map)
}

/// Port of `mapOpenCodeEvent` (`packages/opencode/src/events.ts:4`).
pub fn map_open_code_event(event: Value) -> Result<Option<Value>, String> {
    if is_nullish(&event) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading 'data')",
            if event.is_null() { "null" } else { "undefined" }
        ));
    }
    let empty_obj = Value::Object(Map::new());
    let data = match prop(&event, "data") {
        Some(v) if !is_nullish(v) => v,
        _ => &empty_obj,
    };
    let Some(Value::String(session_id)) = prop(data, "sessionID") else {
        return Ok(None);
    };
    if session_id.is_empty() {
        return Ok(None);
    }
    let sid = Value::String(session_id.clone());
    let event_type = prop(&event, "type").and_then(Value::as_str).unwrap_or("");

    let mapped = match event_type {
        "session.text.delta" => obj(vec![
            ("type", Value::String("text".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("delta", Value::String(str_or(data, "delta", ""))),
        ]),
        "session.reasoning.started" => obj(vec![
            ("type", Value::String("reasoning-start".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
        ]),
        "session.reasoning.delta" => obj(vec![
            ("type", Value::String("reasoning".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("delta", Value::String(str_or(data, "delta", ""))),
        ]),
        "session.step.started" => obj(vec![
            ("type", Value::String("status".into())),
            ("sessionId", sid),
            ("status", Value::String("thinking".into())),
            ("message", Value::Null),
            ("attempt", Value::Null),
        ]),
        "session.tool.input.started" => obj(vec![
            ("type", Value::String("tool-start".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("callId", Value::String(str_or(data, "id", ""))),
            ("name", Value::String(str_or(data, "name", "tool"))),
        ]),
        "session.tool.input.delta" => obj(vec![
            ("type", Value::String("tool-input".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("callId", Value::String(str_or(data, "id", ""))),
            ("delta", Value::String(str_or(data, "delta", ""))),
        ]),
        "session.tool.input.ended" => obj(vec![
            ("type", Value::String("tool-input-end".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("callId", Value::String(str_or(data, "id", ""))),
            ("text", Value::String(str_or(data, "text", ""))),
        ]),
        "session.tool.called" => {
            let input = match prop(data, "input") {
                Some(v) if !is_nullish(v) => v.clone(),
                _ => Value::Object(Map::new()),
            };
            obj(vec![
                ("type", Value::String("tool-call".into())),
                ("sessionId", sid),
                (
                    "messageId",
                    Value::String(str_or(data, "assistantMessageID", "")),
                ),
                ("callId", Value::String(str_or(data, "id", ""))),
                ("input", input),
            ])
        }
        "session.tool.success" => obj(vec![
            ("type", Value::String("tool-result".into())),
            ("sessionId", sid),
            (
                "messageId",
                Value::String(str_or(data, "assistantMessageID", "")),
            ),
            ("callId", Value::String(str_or(data, "id", ""))),
            (
                "content",
                Value::String(text_of_content(prop(data, "content"))),
            ),
            ("isError", Value::Bool(false)),
        ]),
        "session.tool.failed" => {
            let err = error_text(prop(data, "error"));
            let content = if !err.is_empty() {
                err
            } else {
                let tc = text_of_content(prop(data, "content"));
                if !tc.is_empty() {
                    tc
                } else {
                    "OpenCode tool call failed".to_owned()
                }
            };
            obj(vec![
                ("type", Value::String("tool-result".into())),
                ("sessionId", sid),
                (
                    "messageId",
                    Value::String(str_or(data, "assistantMessageID", "")),
                ),
                ("callId", Value::String(str_or(data, "id", ""))),
                ("content", Value::String(content)),
                ("isError", Value::Bool(true)),
            ])
        }
        "permission.asked" => {
            let resources = match prop(data, "resources") {
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|v| Value::String(js_to_string(v)))
                    .collect(),
                _ => Vec::new(),
            };
            let message = match prop(data, "message") {
                Some(Value::String(s)) => Value::String(s.clone()),
                _ => Value::Null,
            };
            obj(vec![
                ("type", Value::String("permission".into())),
                ("sessionId", sid),
                ("requestId", Value::String(str_or(data, "id", ""))),
                ("action", Value::String(str_or(data, "action", "tool"))),
                ("resources", Value::Array(resources)),
                ("message", message),
            ])
        }
        "session.usage.updated" => {
            let tokens = prop(data, "tokens");
            let input_tokens = tokens.and_then(|t| prop(t, "input"));
            let output_tokens = tokens.and_then(|t| prop(t, "output"));
            obj(vec![
                ("type", Value::String("usage".into())),
                ("sessionId", sid),
                ("cost", num_or_zero(prop(data, "cost"))),
                ("inputTokens", num_or_zero(input_tokens)),
                ("outputTokens", num_or_zero(output_tokens)),
            ])
        }
        "session.status" => {
            let Some(status) = prop(data, "status") else {
                return Ok(None);
            };
            if !status.is_object() {
                return Ok(None);
            }
            match prop(status, "type").and_then(Value::as_str) {
                Some("retry") => {
                    let action_msg = prop(status, "action")
                        .and_then(|a| prop(a, "message"))
                        .and_then(Value::as_str);
                    let status_msg = prop(status, "message").and_then(Value::as_str);
                    let message = action_msg
                        .or(status_msg)
                        .map(|s| Value::String(s.to_owned()))
                        .unwrap_or(Value::Null);
                    let attempt = match prop(status, "attempt") {
                        Some(v) if v.is_number() || js::as_number(v).is_some() => v.clone(),
                        _ => Value::Null,
                    };
                    obj(vec![
                        ("type", Value::String("status".into())),
                        ("sessionId", sid),
                        ("status", Value::String("retry".into())),
                        ("message", message),
                        ("attempt", attempt),
                    ])
                }
                Some("busy") => obj(vec![
                    ("type", Value::String("status".into())),
                    ("sessionId", sid),
                    ("status", Value::String("busy".into())),
                    ("message", Value::Null),
                    ("attempt", Value::Null),
                ]),
                _ => return Ok(None),
            }
        }
        "session.retry.scheduled" => {
            let err = error_text(prop(data, "error"));
            let message = if err.is_empty() {
                "Retrying the request".to_owned()
            } else {
                err
            };
            let attempt = match prop(data, "attempt") {
                Some(v) if v.is_number() || js::as_number(v).is_some() => v.clone(),
                _ => Value::Null,
            };
            obj(vec![
                ("type", Value::String("status".into())),
                ("sessionId", sid),
                ("status", Value::String("retry".into())),
                ("message", Value::String(message)),
                ("attempt", attempt),
            ])
        }
        "session.idle" => obj(vec![
            ("type", Value::String("idle".into())),
            ("sessionId", sid),
        ]),
        "session.execution.succeeded" => obj(vec![
            ("type", Value::String("done".into())),
            ("sessionId", sid),
            ("outcome", Value::String("succeeded".into())),
            ("error", Value::Null),
        ]),
        "session.execution.failed" => {
            let err = error_text(prop(data, "error"));
            let error = if err.is_empty() {
                "OpenCode execution failed".to_owned()
            } else {
                err
            };
            obj(vec![
                ("type", Value::String("done".into())),
                ("sessionId", sid),
                ("outcome", Value::String("failed".into())),
                ("error", Value::String(error)),
            ])
        }
        "session.execution.interrupted" => obj(vec![
            ("type", Value::String("done".into())),
            ("sessionId", sid),
            ("outcome", Value::String("interrupted".into())),
            ("error", Value::Null),
        ]),
        _ => return Ok(None),
    };

    Ok(Some(mapped))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_text_and_usage_events() {
        let ev = map_open_code_event(json!({
            "type": "session.text.delta",
            "data": {"sessionID": "s1", "assistantMessageID": "m1", "delta": "hi"}
        }))
        .unwrap()
        .unwrap();
        assert_eq!(ev["type"], json!("text"));
        assert_eq!(ev["delta"], json!("hi"));

        let usage = map_open_code_event(json!({
            "type": "session.usage.updated",
            "data": {"sessionID": "s1", "cost": 0.5, "tokens": {"input": 10, "output": 20}}
        }))
        .unwrap()
        .unwrap();
        assert_eq!(usage["inputTokens"], json!(10));
        assert_eq!(usage["outputTokens"], json!(20));
    }
}
