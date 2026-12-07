//! The Rust port of `apps/desktop/src/filePath.ts`.

#![forbid(unsafe_code)]

use crate::utf16;
use serde_json::{Map, Value};
use url::Url;

const KNOWN_FILENAMES: &[&str] = &[
    "Dockerfile",
    "Gemfile",
    "Justfile",
    "LICENSE",
    "Makefile",
    "Procfile",
    "Rakefile",
];

const KNOWN_EXTENSIONS: &[&str] = &[
    "astro", "bash", "c", "cc", "cfg", "cjs", "conf", "cpp", "css", "csv", "env", "fish", "gif",
    "go", "gql", "graphql", "h", "hpp", "htm", "html", "ini", "java", "jpeg", "jpg", "js", "json",
    "jsx", "kt", "lock", "log", "md", "mdx", "mjs", "pdf", "png", "proto", "ps1", "py", "rs",
    "scss", "sh", "sql", "svelte", "svg", "swift", "toml", "ts", "tsx", "txt", "vue", "wasm",
    "webp", "xml", "yaml", "yml", "zsh",
];

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn decode_uri_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_forbidden_char(c: char) -> bool {
    c.is_whitespace()
        || c == '\u{feff}'
        || matches!(c, '<' | '>' | '|' | '*' | '?' | '{' | '}' | '"' | '\'')
}

fn strip_line_suffix(value: &str) -> (&str, Option<f64>) {
    // Matches /^(.*?)(?::(\d+)|#L?(\d+))$/ (note: '.' does not match \n or \r, already excluded by \s check).
    let bytes = value.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1].is_ascii_digit() {
        end -= 1;
    }
    if end == bytes.len() {
        return (value, None);
    }
    let digits = &value[end..];
    if end >= 1 && bytes[end - 1] == b':' {
        let num = digits.parse::<f64>().unwrap_or(f64::NAN);
        return (&value[..end - 1], Some(num));
    }
    if end >= 1 && bytes[end - 1] == b'#' {
        let num = digits.parse::<f64>().unwrap_or(f64::NAN);
        return (&value[..end - 1], Some(num));
    }
    if end >= 2 && bytes[end - 2] == b'#' && bytes[end - 1] == b'L' {
        let num = digits.parse::<f64>().unwrap_or(f64::NAN);
        return (&value[..end - 2], Some(num));
    }
    (value, None)
}

fn is_dotfile_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('.') else {
        return false;
    };
    !rest.is_empty()
        && rest
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

fn extract_extension(name: &str) -> Option<String> {
    let dot = name.rfind('.')?;
    let ext = &name[dot + 1..];
    let mut chars = ext.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if ext.len() > 10 || !chars.all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

fn make_ref(path: String, line: Option<f64>) -> Value {
    let mut out = Map::with_capacity(2);
    out.insert("path".to_owned(), Value::String(path));
    out.insert(
        "line".to_owned(),
        match line {
            Some(n) => serde_json::Number::from_f64(n)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            None => Value::Null,
        },
    );
    Value::Object(out)
}

/// Port of `parseFileReference` (`apps/desktop/src/filePath.ts:80`).
pub fn parse_file_reference(raw: String) -> Result<Option<Value>, String> {
    let mut value = js_trim(&raw).to_owned();
    let len_u16 = utf16::units(&value).len();
    if len_u16 == 0 || len_u16 > 300 {
        return Ok(None);
    }

    if value.starts_with("file://") {
        let Ok(parsed) = Url::parse(&value) else {
            return Ok(None);
        };
        let Some(decoded) = decode_uri_component(parsed.path()) else {
            return Ok(None);
        };
        value = decoded;
    }

    if value.contains("://") || value.starts_with("//") {
        return Ok(None);
    }
    if value.chars().any(is_forbidden_char) {
        return Ok(None);
    }
    if value.starts_with('$') || value.starts_with('-') || value.starts_with('~') {
        return Ok(None);
    }

    let (base, line) = strip_line_suffix(&value);
    let normalized = base.replace('\\', "/");
    let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);

    if normalized.is_empty() || normalized == "." || normalized == ".." || normalized.ends_with('/')
    {
        return Ok(None);
    }

    let name = normalized.rsplit('/').next().unwrap_or("");
    if name.is_empty() {
        return Ok(None);
    }
    if KNOWN_FILENAMES.contains(&name) || is_dotfile_name(name) {
        return Ok(Some(make_ref(normalized.to_owned(), line)));
    }

    let Some(ext) = extract_extension(name) else {
        return Ok(None);
    };
    if !KNOWN_EXTENSIONS.contains(&ext.as_str()) {
        return Ok(None);
    }
    Ok(Some(make_ref(normalized.to_owned(), line)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_file_references_and_rejects_urls() {
        assert_eq!(
            parse_file_reference("src/App.tsx:42".into()).unwrap(),
            Some(json!({"path": "src/App.tsx", "line": 42.0}))
        );
        assert_eq!(
            parse_file_reference("file:///tmp/Makefile:10".into()).unwrap(),
            Some(json!({"path": "/tmp/Makefile", "line": 10.0}))
        );
        assert_eq!(
            parse_file_reference("https://example.com/a.ts".into()).unwrap(),
            None
        );
        assert_eq!(
            parse_file_reference(".gitignore".into()).unwrap(),
            Some(json!({"path": ".gitignore", "line": null}))
        );
    }
}
