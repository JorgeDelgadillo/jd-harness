//! The Rust port of `packages/core/src/btw.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};

const MAX_MAIN_SNAPSHOT_CHARS: usize = 6_000;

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

fn js_slice_end(len: usize, cap: f64) -> usize {
    if cap.is_nan() || cap == f64::NEG_INFINITY {
        return 0;
    }
    if cap == f64::INFINITY {
        return len;
    }
    let t = cap.trunc();
    if t < 0.0 {
        let idx = (len as f64) + t;
        if idx <= 0.0 {
            0
        } else {
            (idx as usize).min(len)
        }
    } else if t >= len as f64 {
        len
    } else {
        t as usize
    }
}

fn truncate_str(text: &str, cap: f64) -> String {
    let units = utf16::units(text);
    if (units.len() as f64) <= cap {
        return text.to_owned();
    }
    let end = js_slice_end(units.len(), cap);
    format!(
        "{}\n…[truncated {} chars]",
        utf16::slice(&units, 0, end),
        js::number_to_string((units.len() as f64) - cap)
    )
}

fn clean_for_json(v: &Value) -> Value {
    match v {
        Value::Number(_) | Value::Bool(_) | Value::String(_) | Value::Null => v.clone(),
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
            if let Some(n) = js::as_number(v) {
                return if n.is_finite() {
                    if n == 0.0 {
                        Value::Number(0.into())
                    } else {
                        serde_json::Number::from_f64(n)
                            .map(Value::Number)
                            .unwrap_or(Value::Null)
                    }
                } else {
                    Value::Null
                };
            }
            let mut out = Map::new();
            for (k, val) in map {
                if !js::is_undefined(val) {
                    out.insert(k.clone(), clean_for_json(val));
                }
            }
            Value::Object(out)
        }
    }
}

/// Port of `parseBtwCommand` (`packages/core/src/btw.ts:35`).
pub fn parse_btw_command(raw: String) -> Result<Option<Value>, String> {
    let trimmed = js_trim(&raw);
    if !trimmed.starts_with("/btw") {
        return Ok(None);
    }
    let after = &trimmed[4..];
    let (sub, rest_raw) = if let Some(after_colon) = after.strip_prefix(':') {
        let end = after_colon
            .find(|c: char| c.is_whitespace() || c == '\u{feff}')
            .unwrap_or(after_colon.len());
        let candidate = &after_colon[..end];
        let lower = candidate.to_ascii_lowercase();
        if !matches!(lower.as_str(), "tangent" | "ask" | "summarize" | "inject") {
            return Ok(None);
        }
        (lower, &after_colon[end..])
    } else if after.is_empty()
        || after
            .chars()
            .next()
            .is_some_and(|c| c.is_whitespace() || c == '\u{feff}')
    {
        (String::new(), after)
    } else {
        return Ok(None);
    };

    let rest = js_trim(rest_raw);
    let mut out = Map::with_capacity(3);
    match sub.as_str() {
        "summarize" => {
            out.insert("kind".to_owned(), Value::String("handoff".into()));
            out.insert("mode".to_owned(), Value::String("summarize".into()));
        }
        "inject" => {
            out.insert("kind".to_owned(), Value::String("handoff".into()));
            out.insert("mode".to_owned(), Value::String("inject".into()));
        }
        "tangent" => {
            out.insert("kind".to_owned(), Value::String("open_or_send".into()));
            out.insert("mode".to_owned(), Value::String("tangent".into()));
            out.insert("prompt".to_owned(), Value::String(rest.into()));
        }
        "ask" => {
            out.insert("kind".to_owned(), Value::String("open_or_send".into()));
            out.insert("mode".to_owned(), Value::String("ask".into()));
            out.insert("prompt".to_owned(), Value::String(rest.into()));
        }
        _ => {
            out.insert("kind".to_owned(), Value::String("open_or_send".into()));
            out.insert("mode".to_owned(), Value::String("aside".into()));
            out.insert("prompt".to_owned(), Value::String(rest.into()));
        }
    }
    Ok(Some(Value::Object(out)))
}

fn task_state_empty(state: &Value) -> Result<bool, String> {
    for key in [
        "goals",
        "constraints",
        "decisions",
        "relevantFiles",
        "checks",
        "openErrors",
        "nextSteps",
    ] {
        let Some(v) = prop_access(state, key)? else {
            return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
        };
        if is_nullish(v) {
            return Err("TypeError: Cannot read properties of null (reading 'length')".into());
        }
        if let Value::Array(a) = v
            && !a.is_empty()
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn format_task_state(state: &Value) -> Result<String, String> {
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
        let Some(Value::Array(items)) = prop_access(state, key)? else {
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
    Ok(if lines.len() > 1 {
        lines.join("\n")
    } else {
        String::new()
    })
}

/// Port of `buildMainSessionSnapshot` (`packages/core/src/btw.ts:79`).
pub fn build_main_session_snapshot(input: Value) -> Result<String, String> {
    let max_chars = match prop_access(&input, "maxChars")? {
        Some(v) if !is_nullish(v) => v.as_f64().or_else(|| js::as_number(v)).unwrap_or(f64::NAN),
        _ => MAX_MAIN_SNAPSHOT_CHARS as f64,
    };
    let mut sections: Vec<String> = Vec::new();

    if let Some(ts) = prop_access(&input, "taskState")?
        && !is_nullish(ts)
        && ts != &Value::Bool(false)
        && ts != &Value::String(String::new())
        && !task_state_empty(ts)?
    {
        sections.push(format_task_state(ts)?);
    }

    if let Some(sum) = prop_access(&input, "summary")?
        && !is_nullish(sum)
        && sum != &Value::Bool(false)
        && sum != &Value::String(String::new())
    {
        let Value::String(s) = sum else {
            return Err("TypeError: input.summary.trim is not a function".into());
        };
        let t = js_trim(s);
        if !t.is_empty() {
            sections.push(format!("Main session summary:\n{t}"));
        }
    }

    let messages = match prop_access(&input, "messages")? {
        Some(Value::Array(items)) => items,
        _ => return Err("TypeError: Cannot read properties of undefined (reading 'slice')".into()),
    };
    let start = messages.len().saturating_sub(10);
    let mut recent_lines = Vec::new();
    for msg in &messages[start..] {
        let Some(Value::Array(content)) = prop_access(msg, "content")? else {
            return Err("TypeError: Cannot read properties of undefined (reading 'filter')".into());
        };
        let mut texts = Vec::new();
        for b in content {
            if prop_access(b, "type")?.and_then(Value::as_str) == Some("text") {
                let Some(Value::String(t)) = prop_access(b, "text")? else {
                    return Err("TypeError: b.text.trim is not a function".into());
                };
                let trimmed = js_trim(t);
                if !trimmed.is_empty() {
                    texts.push(trimmed.to_owned());
                }
            }
        }
        let joined = texts.join("\n");
        if joined.is_empty() {
            continue;
        }
        let role_label = if prop_access(msg, "role")?.and_then(Value::as_str) == Some("user") {
            "User"
        } else {
            "Assistant"
        };
        recent_lines.push(format!("{role_label}: {}", truncate_str(&joined, 800.0)));
    }
    if !recent_lines.is_empty() {
        sections.push(format!(
            "Recent main session messages (read-only snapshot):\n{}",
            recent_lines.join("\n")
        ));
    }
    if sections.is_empty() {
        return Ok(String::new());
    }
    Ok(truncate_str(&sections.join("\n\n"), max_chars))
}

/// Port of `buildBtwSystemPrompt` (`packages/core/src/btw.ts:118`).
pub fn build_btw_system_prompt(input: Value) -> Result<String, String> {
    let Some(Value::Array(tool_names_arr)) = prop_access(&input, "toolNames")? else {
        return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
    };
    let tool_list = if tool_names_arr.is_empty() {
        "none".to_owned()
    } else {
        tool_names_arr
            .iter()
            .map(|v| {
                if is_nullish(v) {
                    String::new()
                } else {
                    js_to_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    };

    let workdir = prop_access(&input, "workdir")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let now_val = prop_access(&input, "now")?;
    let now_date = match now_val {
        Some(Value::String(s)) => {
            let units = utf16::units(s);
            utf16::slice(&units, 0, units.len().min(10))
        }
        _ => return Err("TypeError: input.now.slice is not a function".into()),
    };

    let mut base_lines = vec![
        "You are jd-harness running an isolated BTW side conversation.".to_owned(),
        format!("Working directory: {workdir}"),
        format!("Current date: {now_date}"),
        format!("Available tools: {tool_list}"),
        "This side conversation is isolated from the main session transcript. Nothing you say here enters the main session unless the user explicitly runs /btw:summarize or /btw:inject.".to_owned(),
    ];

    let mode = prop_access(&input, "mode")?.and_then(Value::as_str);
    if mode == Some("tangent") {
        base_lines.push(
            "Mode: tangent (contextless). You have no main-session context; answer independently."
                .to_owned(),
        );
        return Ok(base_lines.join("\n"));
    }

    if mode == Some("ask") {
        base_lines.push(
            "Mode: ask (read-only). You cannot write files, edit files, or execute shell commands. Only read-only inspection is allowed.".to_owned(),
        );
    } else {
        base_lines.push(
            "Mode: aside (context-aware). Use the read-only snapshot of the main session below for background context.".to_owned(),
        );
    }

    if let Some(snap) = prop_access(&input, "mainSnapshot")?
        && !is_nullish(snap)
        && snap != &Value::Bool(false)
        && snap != &Value::String(String::new())
    {
        let Value::String(s) = snap else {
            return Err("TypeError: input.mainSnapshot.trim is not a function".into());
        };
        let t = js_trim(s);
        if !t.is_empty() {
            return Ok(format!("{}\n\n{t}", base_lines.join("\n")));
        }
    }
    Ok(base_lines.join("\n"))
}

/// Port of `formatBtwTranscript` (`packages/core/src/btw.ts:161`).
pub fn format_btw_transcript(messages: Vec<Value>) -> Result<String, String> {
    let mut lines = Vec::new();
    for msg in &messages {
        let Some(Value::Array(content)) = prop_access(msg, "content")? else {
            return Err("TypeError: msg.content is not iterable".into());
        };
        let mut parts = Vec::new();
        for block in content {
            let kind = prop_access(block, "type")?.and_then(Value::as_str);
            match kind {
                Some("text") => {
                    let Some(Value::String(t)) = prop_access(block, "text")? else {
                        return Err("TypeError: block.text.trim is not a function".into());
                    };
                    let trimmed = js_trim(t);
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_owned());
                    }
                }
                Some("tool_call") => {
                    let name = prop_access(block, "name")?
                        .map(js_to_string)
                        .unwrap_or_else(|| "undefined".into());
                    let call_id = prop_access(block, "callId")?
                        .map(js_to_string)
                        .unwrap_or_else(|| "undefined".into());
                    let input_str = match prop_access(block, "input")? {
                        None => "undefined".to_owned(),
                        Some(v) if js::is_undefined(v) => "undefined".to_owned(),
                        Some(v) => serde_json::to_string(&clean_for_json(v))
                            .unwrap_or_else(|_| "undefined".into()),
                    };
                    parts.push(format!("[Tool call {name} ({call_id})]: {input_str}"));
                }
                Some("tool_result") => {
                    let call_id = prop_access(block, "callId")?
                        .map(js_to_string)
                        .unwrap_or_else(|| "undefined".into());
                    let is_err = prop_access(block, "isError")?.is_some_and(|v| {
                        !is_nullish(v)
                            && v != &Value::Bool(false)
                            && v != &Value::String(String::new())
                            && v.as_f64() != Some(0.0)
                    });
                    let status = if is_err { " ERROR" } else { "" };
                    let content_str = prop_access(block, "content")?
                        .map(js_to_string)
                        .unwrap_or_else(|| "undefined".into());
                    parts.push(format!("[Tool result ({call_id}){status}]: {content_str}"));
                }
                _ => {}
            }
        }
        if parts.is_empty() {
            continue;
        }
        let role_label = if prop_access(msg, "role")?.and_then(Value::as_str) == Some("user") {
            "User"
        } else {
            "Assistant"
        };
        lines.push(format!("{role_label}: {}", parts.join("\n")));
    }
    Ok(lines.join("\n\n"))
}

fn thread_label(thread: &Value) -> Result<String, String> {
    let Some(Value::String(title)) = prop_access(thread, "title")? else {
        return Err("TypeError: thread.title.trim is not a function".into());
    };
    let trimmed = js_trim(title);
    if !trimmed.is_empty() {
        return Ok(trimmed.to_owned());
    }
    let mode = prop_access(thread, "mode")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    Ok(format!("BTW ({mode})"))
}

/// Port of `formatBtwInjectHandoff` (`packages/core/src/btw.ts:181`).
pub fn format_btw_inject_handoff(thread: Value, messages: Vec<Value>) -> Result<String, String> {
    let label = thread_label(&thread)?;
    let body = format_btw_transcript(messages)?;
    Ok(format!("[BTW Full Discussion — {label}]\n\n{body}"))
}

/// Port of `formatBtwSummaryHandoff` (`packages/core/src/btw.ts:187`).
pub fn format_btw_summary_handoff(thread: Value, summary: String) -> Result<String, String> {
    let label = thread_label(&thread)?;
    Ok(format!("[BTW Summary — {label}]\n\n{}", js_trim(&summary)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_commands_and_builds_prompts() {
        assert_eq!(
            parse_btw_command("/btw:tangent hi".into()).unwrap(),
            Some(json!({"kind": "open_or_send", "mode": "tangent", "prompt": "hi"}))
        );
        let prompt = build_btw_system_prompt(json!({
            "mode": "ask",
            "workdir": "/tmp",
            "toolNames": ["read_file"],
            "now": "2026-12-07T12:00:00Z"
        }))
        .unwrap();
        assert!(prompt.contains("Mode: ask (read-only)"));
        assert!(prompt.contains("Current date: 2026-12-07"));
    }
}
