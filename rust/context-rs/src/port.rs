//! The Rust port of `packages/core/src/context.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};

const MESSAGE_OVERHEAD_TOKENS: f64 = 8.0;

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

fn require_string_len(v: Option<&Value>) -> Result<usize, String> {
    match v {
        None => Err("TypeError: Cannot read properties of undefined (reading 'length')".into()),
        Some(val) if is_nullish(val) => Err(format!(
            "TypeError: Cannot read properties of {} (reading 'length')",
            if val.is_null() { "null" } else { "undefined" }
        )),
        Some(Value::String(s)) => Ok(utf16::units(s).len()),
        Some(Value::Array(a)) => Ok(a.len()),
        Some(_) => Ok(0),
    }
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

fn js_json_stringify(v: &Value) -> Result<String, String> {
    if js::is_undefined(v) {
        return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
    }
    let cleaned = clean_for_json(v);
    serde_json::to_string(&cleaned).map_err(|e| format!("TypeError: {e}"))
}

fn tokens_for_len(len: usize) -> f64 {
    ((len as f64) / 4.0).ceil()
}

/// Port of `estimateTokens` (`packages/core/src/context.ts:11`).
pub fn estimate_tokens(text: String) -> Result<f64, String> {
    Ok(tokens_for_len(utf16::units(&text).len()))
}

/// Port of `estimateToolSchemaMetrics` (`packages/core/src/context.ts:15`).
pub fn estimate_tool_schema_metrics(schema: Value) -> Result<Value, String> {
    let mut obj = Map::with_capacity(3);
    if let Some(v) = prop_access(&schema, "name")?
        && !js::is_undefined(v)
    {
        obj.insert("name".to_owned(), v.clone());
    }
    if let Some(v) = prop_access(&schema, "description")?
        && !js::is_undefined(v)
    {
        obj.insert("description".to_owned(), v.clone());
    }
    if let Some(v) = prop_access(&schema, "input_schema")?
        && !js::is_undefined(v)
    {
        obj.insert("input_schema".to_owned(), v.clone());
    }
    let serialized = js_json_stringify(&Value::Object(obj))?;
    let chars = utf16::units(&serialized).len();
    let mut out = Map::with_capacity(2);
    out.insert("tokens".to_owned(), js::number(tokens_for_len(chars)));
    out.insert("chars".to_owned(), js::number(chars as f64));
    Ok(Value::Object(out))
}

fn block_metrics(block: &Value) -> Result<(f64, usize), String> {
    let kind = prop_access(block, "type")?.and_then(Value::as_str);
    match kind {
        Some("text") => {
            let len = require_string_len(prop_access(block, "text")?)?;
            Ok((tokens_for_len(len), len))
        }
        Some("tool_call") => {
            let input_val = match prop_access(block, "input")? {
                Some(v) if !is_nullish(v) => v.clone(),
                _ => Value::Object(Map::new()),
            };
            let input_json = js_json_stringify(&input_val)?;
            let input_len = utf16::units(&input_json).len();
            let name_len = require_string_len(prop_access(block, "name")?)?;
            Ok((
                tokens_for_len(input_len) + tokens_for_len(name_len),
                input_len + name_len,
            ))
        }
        Some("tool_result") => {
            let len = require_string_len(prop_access(block, "content")?)?;
            Ok((tokens_for_len(len), len))
        }
        _ => Err("TypeError: Cannot read properties of undefined (reading 'tokens')".into()),
    }
}

fn message_content_slice(message: &Value) -> Result<&[Value], String> {
    match prop_access(message, "content")? {
        Some(Value::Array(items)) => Ok(items.as_slice()),
        _ => Err("TypeError: message.content is not iterable".into()),
    }
}

fn message_tokens(message: &Value) -> Result<f64, String> {
    let mut total = MESSAGE_OVERHEAD_TOKENS;
    for block in message_content_slice(message)? {
        total += block_metrics(block)?.0;
    }
    Ok(total)
}

fn total_tokens(messages: &[Value]) -> Result<f64, String> {
    let mut total = 0.0;
    for m in messages {
        total += message_tokens(m)?;
    }
    Ok(total)
}

fn to_provider_msg(m: &Value) -> Result<Value, String> {
    let role = prop_access(m, "role")?
        .cloned()
        .unwrap_or_else(js::undefined);
    let content = prop_access(m, "content")?
        .cloned()
        .unwrap_or_else(js::undefined);
    let mut out = Map::with_capacity(2);
    out.insert("role".to_owned(), role);
    out.insert("content".to_owned(), content);
    Ok(Value::Object(out))
}

/// Port of `historyTokenCount` (`packages/core/src/context.ts:52`).
pub fn history_token_count(history: Vec<Value>) -> Result<f64, String> {
    let mut mapped = Vec::with_capacity(history.len());
    for m in &history {
        mapped.push(to_provider_msg(m)?);
    }
    total_tokens(&mapped)
}

/// Port of `splitForCompaction` (`packages/core/src/context.ts:70`).
pub fn split_for_compaction(history: Vec<Value>, max_context_tokens: f64) -> Result<Value, String> {
    if history_token_count(history.clone())? <= max_context_tokens * 0.8 {
        let mut out = Map::with_capacity(3);
        out.insert("needed".to_owned(), Value::Bool(false));
        out.insert("head".to_owned(), Value::Array(Vec::new()));
        out.insert("tail".to_owned(), Value::Array(history));
        return Ok(Value::Object(out));
    }

    let tail_target = max_context_tokens * 0.35;
    let mut tail_tokens = 0.0;
    let mut cut = history.len();
    for index in (0..history.len()).rev() {
        let message = &history[index];
        if is_nullish(message)
            || message == &Value::Bool(false)
            || message == &Value::String(String::new())
        {
            continue;
        }
        let pm = to_provider_msg(message)?;
        tail_tokens += message_tokens(&pm)?;
        if tail_tokens > tail_target {
            cut = index + 1;
            break;
        }
    }

    while cut > 0 {
        if let Some(first) = history.get(cut)
            && !is_nullish(first)
        {
            let role = prop_access(first, "role")?.and_then(Value::as_str);
            if role == Some("user") {
                let content = message_content_slice(first)?;
                let mut all_tool_result = !content.is_empty();
                for block in content {
                    if prop_access(block, "type")?.and_then(Value::as_str) != Some("tool_result") {
                        all_tool_result = false;
                        break;
                    }
                }
                if !all_tool_result {
                    break;
                }
            }
        }
        cut -= 1;
    }

    if cut == 0 || cut >= history.len() {
        let mut out = Map::with_capacity(3);
        out.insert("needed".to_owned(), Value::Bool(false));
        out.insert("head".to_owned(), Value::Array(Vec::new()));
        out.insert("tail".to_owned(), Value::Array(history));
        return Ok(Value::Object(out));
    }

    let mut out = Map::with_capacity(3);
    out.insert("needed".to_owned(), Value::Bool(true));
    out.insert("head".to_owned(), Value::Array(history[..cut].to_vec()));
    out.insert("tail".to_owned(), Value::Array(history[cut..].to_vec()));
    Ok(Value::Object(out))
}

fn starts_invalid(message: &Value) -> Result<bool, String> {
    if is_nullish(message) {
        return Ok(true);
    }
    if prop_access(message, "role")?.and_then(Value::as_str) != Some("user") {
        return Ok(true);
    }
    let content = prop_access(message, "content")?;
    let Some(content_val) = content else {
        return Err("TypeError: Cannot read properties of undefined (reading '0')".into());
    };
    if is_nullish(content_val) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading '0')",
            if content_val.is_null() {
                "null"
            } else {
                "undefined"
            }
        ));
    }
    let first = content_val.as_array().and_then(|a| a.first());
    let Some(first_val) = first else {
        return Ok(false);
    };
    if js::is_undefined(first_val) {
        return Ok(false);
    }
    Ok(prop_access(first_val, "type")?.and_then(Value::as_str) == Some("tool_result"))
}

/// Port of `buildProviderMessages` (`packages/core/src/context.ts:118`).
pub fn build_provider_messages(
    history: Vec<Value>,
    max_context_tokens: f64,
) -> Result<Vec<Value>, String> {
    let mut messages = Vec::with_capacity(history.len());
    for m in &history {
        messages.push(to_provider_msg(m)?);
    }

    while messages.len() > 1 && total_tokens(&messages)? > max_context_tokens {
        messages.remove(0);
    }

    while messages.len() > 1 && starts_invalid(&messages[0])? {
        messages.remove(0);
    }

    Ok(messages)
}

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Port of `buildSystemPrompt` (`packages/core/src/context.ts:143`).
pub fn build_system_prompt(
    workdir: String,
    tool_names: Vec<String>,
    now: String,
) -> Result<String, String> {
    Ok([
        "You are jd-harness, a personal AI coding and assistant agent.".to_owned(),
        String::new(),
        format!("Workspace directory: {workdir}"),
        format!("Current date: {now}"),
        format!("Platform: {}", node_platform()),
        String::new(),
        "Rules:".to_owned(),
        "- Inspect files with tools before making claims about them; never guess file contents."
            .to_owned(),
        "- Make minimal, focused edits.".to_owned(),
        "- After using tools, briefly report what you did.".to_owned(),
        "- If a request is ambiguous or destructive, ask before acting.".to_owned(),
        format!("- Available tools: {}.", tool_names.join(", ")),
    ]
    .join("\n"))
}

struct Cat {
    tokens: f64,
    chars: usize,
    count: usize,
}

impl Cat {
    fn empty() -> Self {
        Self {
            tokens: 0.0,
            chars: 0,
            count: 0,
        }
    }
    fn to_value(&self) -> Value {
        let mut m = Map::with_capacity(3);
        m.insert("tokens".to_owned(), js::number(self.tokens));
        m.insert("chars".to_owned(), js::number(self.chars as f64));
        m.insert("count".to_owned(), js::number(self.count as f64));
        Value::Object(m)
    }
}

fn set_has(set_val: Option<&Value>, key: &Value) -> Result<bool, String> {
    let Some(v) = set_val else {
        return Err("TypeError: Cannot read properties of undefined (reading 'has')".into());
    };
    if is_nullish(v) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading 'has')",
            if v.is_null() { "null" } else { "undefined" }
        ));
    }
    if let Some(Value::Array(items)) = v.as_object().and_then(|m| m.get("$set")) {
        return Ok(items.contains(key));
    }
    Err("TypeError: input.nativeToolNames.has is not a function".into())
}

/// Port of `buildContextReport` (`packages/core/src/context.ts:197`).
pub fn build_context_report(input: Value) -> Result<Value, String> {
    let sys_val = prop_access(&input, "system")?;
    let sys_len = require_string_len(sys_val)?;
    let system_instructions = if sys_len > 0 {
        Cat {
            tokens: tokens_for_len(sys_len),
            chars: sys_len,
            count: 1,
        }
    } else {
        Cat::empty()
    };

    let mut native_schemas = Cat::empty();
    let mut mcp_schemas = Cat::empty();
    let mut native_tools: Vec<Value> = Vec::new();
    let mut mcp_tools: Vec<Value> = Vec::new();

    let tools = match prop_access(&input, "tools")? {
        Some(Value::Array(items)) => items,
        _ => return Err("TypeError: input.tools is not iterable".into()),
    };
    let native_set = prop_access(&input, "nativeToolNames")?;

    for schema in tools {
        let metrics = estimate_tool_schema_metrics(schema.clone())?;
        let m_tokens = metrics["tokens"].as_f64().unwrap_or(0.0);
        let m_chars = metrics["chars"].as_f64().unwrap_or(0.0) as usize;
        let name = prop_access(schema, "name")?
            .cloned()
            .unwrap_or_else(js::undefined);
        if set_has(native_set, &name)? {
            native_schemas.tokens += m_tokens;
            native_schemas.chars += m_chars;
            native_schemas.count += 1;
            native_tools.push(name);
        } else {
            mcp_schemas.tokens += m_tokens;
            mcp_schemas.chars += m_chars;
            mcp_schemas.count += 1;
            mcp_tools.push(name);
        }
    }

    let mut active_skills = Cat::empty();
    if let Some(skills_val) = prop_access(&input, "activeSkills")?
        && !is_nullish(skills_val)
    {
        let Some(Value::Array(items)) = Some(skills_val) else {
            return Err("TypeError: input.activeSkills is not iterable".into());
        };
        for skill in items {
            let len = require_string_len(Some(skill))?;
            active_skills.tokens += tokens_for_len(len);
            active_skills.chars += len;
            active_skills.count += 1;
        }
    }

    let mut history = Cat::empty();
    let mut tool_results = Cat::empty();
    let mut retrieved_task_state = Cat::empty();

    let messages = match prop_access(&input, "messages")? {
        Some(Value::Array(items)) => items,
        _ => {
            return Err("TypeError: Cannot read properties of undefined (reading 'length')".into());
        }
    };
    let task_state_count_f = match prop_access(&input, "taskStateMessageCount")? {
        Some(v) if !is_nullish(v) => v.as_f64().or_else(|| js::as_number(v)).unwrap_or(f64::NAN),
        _ => 0.0,
    };
    let task_state_count = task_state_count_f.min(messages.len() as f64);

    for (index, message) in messages.iter().enumerate() {
        if is_nullish(message) {
            continue;
        }
        let content = message_content_slice(message)?;
        if (index as f64) < task_state_count {
            retrieved_task_state.tokens += MESSAGE_OVERHEAD_TOKENS;
            retrieved_task_state.count += 1;
            for block in content {
                let (t, c) = block_metrics(block)?;
                retrieved_task_state.tokens += t;
                retrieved_task_state.chars += c;
            }
            continue;
        }

        let mut only_tool_results = !content.is_empty();
        for block in content {
            if prop_access(block, "type")?.and_then(Value::as_str) != Some("tool_result") {
                only_tool_results = false;
                break;
            }
        }
        if only_tool_results {
            tool_results.tokens += MESSAGE_OVERHEAD_TOKENS;
        } else {
            history.tokens += MESSAGE_OVERHEAD_TOKENS;
            history.count += 1;
        }

        for block in content {
            let (t, c) = block_metrics(block)?;
            if prop_access(block, "type")?.and_then(Value::as_str) == Some("tool_result") {
                tool_results.tokens += t;
                tool_results.chars += c;
                tool_results.count += 1;
            } else {
                history.tokens += t;
                history.chars += c;
            }
        }
    }

    if let Some(extra_val) = prop_access(&input, "extraTaskState")?
        && !is_nullish(extra_val)
    {
        let Some(Value::Array(items)) = Some(extra_val) else {
            return Err("TypeError: input.extraTaskState is not iterable".into());
        };
        for state_text in items {
            let len = require_string_len(Some(state_text))?;
            retrieved_task_state.tokens += tokens_for_len(len);
            retrieved_task_state.chars += len;
            retrieved_task_state.count += 1;
        }
    }

    let total_tok = system_instructions.tokens
        + native_schemas.tokens
        + mcp_schemas.tokens
        + active_skills.tokens
        + history.tokens
        + tool_results.tokens
        + retrieved_task_state.tokens;

    let mut categories = Map::with_capacity(7);
    categories.insert(
        "systemInstructions".to_owned(),
        system_instructions.to_value(),
    );
    categories.insert("nativeSchemas".to_owned(), native_schemas.to_value());
    categories.insert("mcpSchemas".to_owned(), mcp_schemas.to_value());
    categories.insert("activeSkills".to_owned(), active_skills.to_value());
    categories.insert("history".to_owned(), history.to_value());
    categories.insert("toolResults".to_owned(), tool_results.to_value());
    categories.insert(
        "retrievedTaskState".to_owned(),
        retrieved_task_state.to_value(),
    );

    let mut out = Map::with_capacity(8);
    out.insert(
        "sessionId".to_owned(),
        prop_access(&input, "sessionId")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "step".to_owned(),
        prop_access(&input, "step")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "model".to_owned(),
        prop_access(&input, "model")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert(
        "maxContextTokens".to_owned(),
        prop_access(&input, "maxContextTokens")?
            .cloned()
            .unwrap_or_else(js::undefined),
    );
    out.insert("totalTokens".to_owned(), js::number(total_tok));
    out.insert("categories".to_owned(), Value::Object(categories));
    out.insert("nativeTools".to_owned(), Value::Array(native_tools));
    out.insert("mcpTools".to_owned(), Value::Array(mcp_tools));
    Ok(Value::Object(out))
}

fn cat_field_str(categories: &Value, cat: &str, field: &str) -> Result<String, String> {
    let c = prop_access(categories, cat)?.ok_or_else(|| {
        format!("TypeError: Cannot read properties of undefined (reading '{field}')")
    })?;
    let v = prop_access(c, field)?;
    Ok(match v {
        None => "undefined".to_owned(),
        Some(val) => js_to_string(val),
    })
}

/// Port of `formatContextReport` (`packages/core/src/context.ts:310`).
pub fn format_context_report(report: Value) -> Result<String, String> {
    let c = prop_access(&report, "categories")?.ok_or_else(|| {
        "TypeError: Cannot read properties of undefined (reading 'systemInstructions')".to_owned()
    })?;
    let step = prop_access(&report, "step")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let total = prop_access(&report, "totalTokens")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());
    let max_ctx = prop_access(&report, "maxContextTokens")?
        .map(js_to_string)
        .unwrap_or_else(|| "undefined".into());

    let sys_t = cat_field_str(c, "systemInstructions", "tokens")?;
    let nat_t = cat_field_str(c, "nativeSchemas", "tokens")?;
    let nat_c = cat_field_str(c, "nativeSchemas", "count")?;
    let mcp_t = cat_field_str(c, "mcpSchemas", "tokens")?;
    let mcp_c = cat_field_str(c, "mcpSchemas", "count")?;
    let ski_t = cat_field_str(c, "activeSkills", "tokens")?;
    let ski_c = cat_field_str(c, "activeSkills", "count")?;
    let his_t = cat_field_str(c, "history", "tokens")?;
    let his_c = cat_field_str(c, "history", "count")?;
    let tr_t = cat_field_str(c, "toolResults", "tokens")?;
    let tr_c = cat_field_str(c, "toolResults", "count")?;
    let ts_t = cat_field_str(c, "retrievedTaskState", "tokens")?;
    let ts_c = cat_field_str(c, "retrievedTaskState", "count")?;

    Ok(format!(
        "[context] step={step} total={total}t/{max_ctx}t \
        (system={sys_t}t, native={nat_t}t[{nat_c}], mcp={mcp_t}t[{mcp_c}], \
        skills={ski_t}t[{ski_c}], history={his_t}t[{his_c}], \
        tool_results={tr_t}t[{tr_c}], task_state={ts_t}t[{ts_c}])"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn estimate_tokens_and_system_prompt() {
        assert_eq!(estimate_tokens("hello".into()).unwrap(), 2.0);
        let prompt =
            build_system_prompt("/tmp".into(), vec!["read_file".into()], "2026-12-07".into())
                .unwrap();
        assert!(prompt.contains("Workspace directory: /tmp"));
        assert!(prompt.contains("Available tools: read_file."));
    }

    #[test]
    fn build_and_format_context_report() {
        let report = build_context_report(json!({
            "sessionId": "s1",
            "step": 1,
            "model": "claude",
            "maxContextTokens": 1000,
            "system": "abcd",
            "tools": [{"name": "read_file", "description": "r", "input_schema": {}}],
            "nativeToolNames": {"$set": ["read_file"]},
            "messages": [{"role": "user", "content": [{"type": "text", "text": "hello"}]}]
        }))
        .unwrap();
        let line = format_context_report(report).unwrap();
        assert!(line.starts_with("[context] step=1 "));
    }
}
