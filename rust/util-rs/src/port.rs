//! The Rust port of `packages/core/src/util.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::Value;

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn js_slice_end(len: usize, cap: f64) -> usize {
    if cap.is_nan() {
        return 0;
    }
    if cap == f64::INFINITY {
        return len;
    }
    if cap == f64::NEG_INFINITY {
        return 0;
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
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        return u128::from_str_radix(hex, 16)
            .map(|n| n as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        return u128::from_str_radix(bin, 2)
            .map(|n| n as f64)
            .unwrap_or(f64::NAN);
    }
    if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
        return u128::from_str_radix(oct, 8)
            .map(|n| n as f64)
            .unwrap_or(f64::NAN);
    }
    if s.eq_ignore_ascii_case("inf")
        || s.eq_ignore_ascii_case("+inf")
        || s.eq_ignore_ascii_case("-inf")
        || s.eq_ignore_ascii_case("nan")
        || s.eq_ignore_ascii_case("+nan")
        || s.eq_ignore_ascii_case("-nan")
    {
        return f64::NAN;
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
            [one] if one.is_null() || js::is_undefined(one) => 0.0,
            [one] => js_to_number(one),
            _ => f64::NAN,
        },
        Value::Object(map) => {
            if let Some(Value::String(bi)) = map.get("$bigint")
                && map.len() == 1
            {
                return js_to_number_str(bi);
            }
            f64::NAN
        }
    }
}

/// Port of `truncate` (`packages/core/src/util.ts:32`).
pub fn truncate(text: String, cap: f64) -> Result<Value, String> {
    let units = utf16::units(&text);
    let len = units.len();
    if (len as f64) <= cap {
        return Ok(Value::String(text));
    }
    let end = js_slice_end(len, cap);
    let mut out = utf16::slice_units(&units, 0, end).to_vec();
    let suffix = format!(
        "\n…[truncated {} chars]",
        js::number_to_string((len as f64) - cap)
    );
    out.extend(suffix.encode_utf16());
    Ok(js::utf16_string(&out))
}

/// Port of `firstLine` (`packages/core/src/util.ts:37`).
pub fn first_line(text: String, cap: Option<f64>) -> Result<Value, String> {
    let cap = cap.unwrap_or(60.0);
    let first = text.split('\n').next().unwrap_or("");
    let line = js_trim(first);
    let units = utf16::units(line);
    if (units.len() as f64) > cap {
        let end = js_slice_end(units.len(), cap);
        let mut out = utf16::slice_units(&units, 0, end).to_vec();
        out.extend("…".encode_utf16());
        Ok(js::utf16_string(&out))
    } else {
        Ok(Value::String(line.to_owned()))
    }
}

/// Port of `positiveInt` (`packages/core/src/util.ts:47`).
pub fn positive_int(value: Value, fallback: f64) -> Result<f64, String> {
    let n = js_to_number(&value);
    if n.is_finite() && n > 0.0 {
        Ok(n.floor())
    } else {
        Ok(fallback)
    }
}

/// Port of `asString` (`packages/core/src/util.ts:52`).
pub fn as_string(value: Value) -> Result<String, String> {
    match value {
        Value::String(s) => Ok(s),
        _ => Ok(String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn truncate_and_first_line_handle_caps() {
        assert_eq!(truncate("hello".into(), 10.0).unwrap(), json!("hello"));
        assert_eq!(
            truncate("hello world".into(), 5.0).unwrap(),
            json!("hello\n…[truncated 6 chars]")
        );
        assert_eq!(
            first_line("  hello world  \nsecond".into(), Some(5.0)).unwrap(),
            json!("hello…")
        );
    }

    #[test]
    fn positive_int_and_as_string_match_js_coercion() {
        assert_eq!(positive_int(json!("42.9"), 10.0).unwrap(), 42.0);
        assert_eq!(positive_int(json!(-5), 10.0).unwrap(), 10.0);
        assert_eq!(as_string(json!("abc")).unwrap(), "abc");
        assert_eq!(as_string(json!(123)).unwrap(), "");
    }
}
