//! The Rust port of `apps/desktop/src/btwCommand.ts`.

#![forbid(unsafe_code)]

use serde_json::{Map, Value};

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Port of `parseBtwCommand` (`apps/desktop/src/btwCommand.ts:11`).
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_all_btw_subcommands() {
        assert_eq!(parse_btw_command("hello".into()).unwrap(), None);
        assert_eq!(
            parse_btw_command("/btw quick question".into()).unwrap(),
            Some(json!({"kind": "open_or_send", "mode": "aside", "prompt": "quick question"}))
        );
        assert_eq!(
            parse_btw_command("/btw:ask check file".into()).unwrap(),
            Some(json!({"kind": "open_or_send", "mode": "ask", "prompt": "check file"}))
        );
        assert_eq!(
            parse_btw_command("/btw:summarize".into()).unwrap(),
            Some(json!({"kind": "handoff", "mode": "summarize"}))
        );
    }
}
