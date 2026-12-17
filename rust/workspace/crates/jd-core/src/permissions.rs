//! Tool permission evaluation and remember-rule construction.
//! Typed Rust module matching the `rust-anything`-gated `permissions-rs` semantics.

#![forbid(unsafe_code)]

use jd_contracts::{PermissionEffect, PermissionRule};
use serde_json::Value;
use url::Url;

const DEFAULT_RULES: [(&str, PermissionEffect); 8] = [
    ("read_file", PermissionEffect::Allow),
    ("read_artifact", PermissionEffect::Allow),
    ("grep", PermissionEffect::Allow),
    ("glob", PermissionEffect::Allow),
    ("web_fetch", PermissionEffect::Ask),
    ("write_file", PermissionEffect::Ask),
    ("edit_file", PermissionEffect::Ask),
    ("bash", PermissionEffect::Ask),
];

pub struct PermissionEngine {
    rules: Vec<PermissionRule>,
}

impl PermissionEngine {
    pub fn new(user_rules: Vec<PermissionRule>) -> Self {
        let mut rules = Vec::with_capacity(DEFAULT_RULES.len() + user_rules.len());
        for (tool, effect) in DEFAULT_RULES {
            rules.push(PermissionRule {
                tool: tool.to_owned(),
                pattern: None,
                effect,
                scope: "global".to_owned(),
                created_at: String::new(),
            });
        }
        rules.extend(user_rules);
        Self { rules }
    }

    pub fn decide(&self, tool: &str, input: &Value) -> PermissionEffect {
        let mut effect = PermissionEffect::Ask;
        let mut denied = false;
        for rule in &self.rules {
            if rule.tool != "*" && rule.tool != tool {
                continue;
            }
            if let Some(pattern) = &rule.pattern {
                let effective_tool = if rule.tool == "*" {
                    tool
                } else {
                    rule.tool.as_str()
                };
                if !arg_matches(effective_tool, pattern, input) {
                    continue;
                }
            }
            if rule.effect == PermissionEffect::Deny {
                denied = true;
            }
            effect = rule.effect;
        }
        if denied {
            PermissionEffect::Deny
        } else {
            effect
        }
    }
}

fn field_str(input: &Value, key: &str) -> String {
    match input.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn path_matches(target: &str, pattern: &str) -> bool {
    let t = target.replace('\\', "/");
    let p = pattern.replace('\\', "/");
    let p = p.trim_end_matches('/');
    t == p || (t.starts_with(p) && t.as_bytes().get(p.len()) == Some(&b'/'))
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

fn arg_matches(tool: &str, pattern: &str, input: &Value) -> bool {
    match tool {
        "bash" => {
            let cmd = field_str(input, "command");
            cmd == pattern
                || (cmd.starts_with(pattern) && cmd.as_bytes().get(pattern.len()) == Some(&b' '))
        }
        "write_file" | "edit_file" => path_matches(&field_str(input, "path"), pattern),
        "web_fetch" => origin_matches(&field_str(input, "url"), pattern),
        _ => false,
    }
}

pub fn build_remember_rule(
    tool: &str,
    input: &Value,
    effect: PermissionEffect,
    created_at: &str,
) -> PermissionRule {
    let pattern = match tool {
        "bash" => Some(field_str(input, "command")),
        "write_file" | "edit_file" => Some(field_str(input, "path")),
        "web_fetch" => Url::parse(&field_str(input, "url"))
            .ok()
            .map(|u| u.origin().ascii_serialization()),
        _ => None,
    };
    PermissionRule {
        tool: tool.to_owned(),
        pattern,
        effect,
        scope: "project".to_owned(),
        created_at: created_at.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn enforces_defaults_and_explicit_deny() {
        let engine = PermissionEngine::new(vec![
            build_remember_rule(
                "bash",
                &json!({"command": "cargo test"}),
                PermissionEffect::Allow,
                "t",
            ),
            build_remember_rule(
                "bash",
                &json!({"command": "rm -rf"}),
                PermissionEffect::Deny,
                "t",
            ),
        ]);
        assert_eq!(
            engine.decide("read_file", &json!({"path": "a.rs"})),
            PermissionEffect::Allow
        );
        assert_eq!(
            engine.decide("bash", &json!({"command": "cargo test --workspace"})),
            PermissionEffect::Allow
        );
        assert_eq!(
            engine.decide("bash", &json!({"command": "rm -rf /tmp/x"})),
            PermissionEffect::Deny
        );
        assert_eq!(
            engine.decide("write_file", &json!({"path": "a.rs"})),
            PermissionEffect::Ask
        );
    }
}
