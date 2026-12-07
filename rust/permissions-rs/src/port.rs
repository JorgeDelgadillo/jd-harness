//! The Rust port of `packages/core/src/permissions.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Map, Value};
use url::Url;

const DEFAULT_RULES: [(&str, &str); 8] = [
    ("read_file", "allow"),
    ("read_artifact", "allow"),
    ("grep", "allow"),
    ("glob", "allow"),
    ("web_fetch", "ask"),
    ("write_file", "ask"),
    ("edit_file", "ask"),
    ("bash", "ask"),
];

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
                if item.is_null() || js::is_undefined(item) {
                    String::new()
                } else {
                    js_to_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(map) => {
            if let Some(Value::String(bi)) = map.get("$bigint")
                && map.len() == 1
            {
                return bi.clone();
            }
            "[object Object]".to_owned()
        }
    }
}

fn prop_access<'a>(obj: &'a Value, key: &str) -> Result<Option<&'a Value>, String> {
    if obj.is_null() || js::is_undefined(obj) {
        return Err(format!(
            "TypeError: Cannot read properties of {} (reading '{key}')",
            if obj.is_null() { "null" } else { "undefined" }
        ));
    }
    Ok(obj.as_object().and_then(|m| m.get(key)))
}

fn prop_string_or_empty(input: &Value, key: &str) -> Result<String, String> {
    let val = prop_access(input, key)?;
    Ok(match val {
        None => String::new(),
        Some(v) if v.is_null() || js::is_undefined(v) => String::new(),
        Some(v) => js_to_string(v),
    })
}

fn path_matches(target: &str, pattern: &str) -> bool {
    let normalized_target = target.replace('\\', "/");
    let normalized_pattern = pattern.replace('\\', "/");
    let normalized_pattern = normalized_pattern.trim_end_matches('/');
    if normalized_target == normalized_pattern {
        return true;
    }
    normalized_target.starts_with(normalized_pattern)
        && normalized_target.as_bytes().get(normalized_pattern.len()) == Some(&b'/')
}

fn origin_matches(target: &str, pattern: &str) -> bool {
    let Ok(t_url) = Url::parse(target) else {
        return false;
    };
    let Ok(p_url) = Url::parse(pattern) else {
        return false;
    };
    t_url.origin().ascii_serialization() == p_url.origin().ascii_serialization()
}

fn safe_origin(url: Option<&Value>) -> Value {
    let s = match url {
        None => "undefined".to_owned(),
        Some(v) => js_to_string(v),
    };
    match Url::parse(&s) {
        Ok(parsed) => Value::String(parsed.origin().ascii_serialization()),
        Err(_) => Value::Null,
    }
}

fn arg_matches(tool: &str, pattern: &str, input: &Value) -> Result<bool, String> {
    match tool {
        "bash" => {
            let cmd = prop_string_or_empty(input, "command")?;
            Ok(cmd == pattern
                || (cmd.starts_with(pattern) && cmd.as_bytes().get(pattern.len()) == Some(&b' ')))
        }
        "write_file" | "edit_file" => {
            let path = prop_string_or_empty(input, "path")?;
            Ok(path_matches(&path, pattern))
        }
        "web_fetch" => {
            let url = prop_string_or_empty(input, "url")?;
            Ok(origin_matches(&url, pattern))
        }
        _ => Ok(false),
    }
}

/// Port of `buildRememberRule` (`packages/core/src/permissions.ts:91`).
pub fn build_remember_rule(
    tool: String,
    input: Value,
    effect: String,
    created_at: String,
) -> Result<Value, String> {
    let pattern = match tool.as_str() {
        "bash" => Value::String(prop_string_or_empty(&input, "command")?),
        "write_file" | "edit_file" => Value::String(prop_string_or_empty(&input, "path")?),
        "web_fetch" => safe_origin(prop_access(&input, "url")?),
        _ => Value::Null,
    };

    let mut out = Map::with_capacity(5);
    out.insert("tool".to_owned(), Value::String(tool));
    out.insert("pattern".to_owned(), pattern);
    out.insert("effect".to_owned(), Value::String(effect));
    out.insert("scope".to_owned(), Value::String("project".to_owned()));
    out.insert("createdAt".to_owned(), Value::String(created_at));
    Ok(Value::Object(out))
}

fn default_rule_value(tool: &str, effect: &str) -> Value {
    let mut m = Map::with_capacity(5);
    m.insert("tool".to_owned(), Value::String(tool.to_owned()));
    m.insert("pattern".to_owned(), Value::Null);
    m.insert("effect".to_owned(), Value::String(effect.to_owned()));
    m.insert("scope".to_owned(), Value::String("global".to_owned()));
    m.insert("createdAt".to_owned(), Value::String(String::new()));
    Value::Object(m)
}

/// Port of class `PermissionEngine` (`packages/core/src/permissions.ts:22`).
pub struct PermissionEngine {
    rules: Vec<Value>,
}

impl PermissionEngine {
    /// Port of `PermissionEngine` constructor (`packages/core/src/permissions.ts:22`).
    pub fn new(user_rules: Value) -> Result<Self, String> {
        let mut rules = Vec::with_capacity(DEFAULT_RULES.len());
        for (tool, effect) in DEFAULT_RULES {
            rules.push(default_rule_value(tool, effect));
        }
        match user_rules {
            Value::Array(items) => rules.extend(items),
            Value::String(s) => {
                for ch in s.chars() {
                    rules.push(Value::String(ch.to_string()));
                }
            }
            _ => return Err("TypeError: userRules is not iterable".to_owned()),
        }
        Ok(Self { rules })
    }

    /// Port of `PermissionEngine.decide` (`packages/core/src/permissions.ts:29`).
    pub fn decide(&mut self, tool: String, input: Value) -> Result<String, String> {
        let mut effect = "ask".to_owned();
        let mut denied = false;
        for rule in &self.rules {
            let rule_tool = prop_access(rule, "tool")?.and_then(Value::as_str);
            let Some(rule_tool) = rule_tool else {
                continue;
            };
            if rule_tool != "*" && rule_tool != tool {
                continue;
            }
            if let Some(pat_val) = prop_access(rule, "pattern")?
                && !pat_val.is_null()
                && !js::is_undefined(pat_val)
            {
                let effective_tool = if rule_tool == "*" {
                    tool.as_str()
                } else {
                    rule_tool
                };
                let pat_str = pat_val.as_str().unwrap_or("");
                if !arg_matches(effective_tool, pat_str, &input)? {
                    continue;
                }
            }
            if let Some(eff_val) = prop_access(rule, "effect")? {
                if eff_val.as_str() == Some("deny") {
                    denied = true;
                }
                if let Some(s) = eff_val.as_str() {
                    effect = s.to_owned();
                }
            }
        }
        if denied {
            Ok("deny".to_owned())
        } else {
            Ok(effect)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_rules_match_baseline_posture() {
        let mut engine = PermissionEngine::new(json!([])).unwrap();
        assert_eq!(
            engine
                .decide("read_file".into(), json!({"path": "a.ts"}))
                .unwrap(),
            "allow"
        );
        assert_eq!(
            engine
                .decide("bash".into(), json!({"command": "ls"}))
                .unwrap(),
            "ask"
        );
        assert_eq!(engine.decide("unknown".into(), json!({})).unwrap(), "ask");
    }

    #[test]
    fn explicit_deny_always_wins() {
        let mut engine = PermissionEngine::new(json!([
            {"tool": "bash", "pattern": null, "effect": "deny", "scope": "global", "createdAt": "t"},
            {"tool": "bash", "pattern": null, "effect": "allow", "scope": "global", "createdAt": "t"},
        ]))
        .unwrap();
        assert_eq!(
            engine
                .decide("bash".into(), json!({"command": "ls"}))
                .unwrap(),
            "deny"
        );
    }

    #[test]
    fn build_remember_rule_extracts_tool_patterns() {
        let web = build_remember_rule(
            "web_fetch".into(),
            json!({"url": "https://example.com/path"}),
            "allow".into(),
            "t1".into(),
        )
        .unwrap();
        assert_eq!(web["pattern"], json!("https://example.com"));
        assert_eq!(web["scope"], json!("project"));
    }
}
