//! The Rust port of `packages/core/src/skills.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_NAME_CHARS: usize = 80;
const MAX_DESCRIPTION_CHARS: usize = 200;
const MAX_FRONTMATTER_BYTES: usize = 4096;

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

fn is_valid_skill_id(skill_id: &str) -> bool {
    let mut chars = skill_id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_inside_root(root_real: &Path, target_real: &Path) -> bool {
    target_real != root_real && target_real.starts_with(root_real)
}

fn parse_frontmatter(raw: &str) -> (HashMap<String, String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (HashMap::new(), js_trim(&normalized).to_owned());
    };
    let Some(end_rel) = rest.find("\n---\n") else {
        return (HashMap::new(), js_trim(&normalized).to_owned());
    };
    let header = &rest[..end_rel];
    let body = js_trim(&rest[end_rel + 5..]).to_owned();
    let mut meta = HashMap::new();
    for line in header.split('\n') {
        let Some(colon) = line.find(':') else {
            continue;
        };
        if colon == 0 {
            continue;
        }
        let key = js_trim(&line[..colon]).to_lowercase();
        let mut value = js_trim(&line[colon + 1..]);
        if (value.starts_with('"') && value.ends_with('"') && value.len() >= 2)
            || (value.starts_with('\'') && value.ends_with('\'') && value.len() >= 2)
        {
            value = js_trim(&value[1..value.len() - 1]);
        }
        if !key.is_empty() && !value.is_empty() {
            meta.insert(key, value.to_owned());
        }
    }
    (meta, body)
}

fn clamp_single_line(value: &str, max_chars: usize) -> String {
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
    let units = utf16::units(&single);
    if units.len() <= max_chars {
        single
    } else {
        format!("{}…", utf16::slice(&units, 0, max_chars - 1))
    }
}

fn resolve_skill_paths(root_real: &Path, skill_id: &str) -> Option<(PathBuf, PathBuf)> {
    if !is_valid_skill_id(skill_id) {
        return None;
    }
    let skill_dir = root_real.join(".agents").join("skills").join(skill_id);
    let skill_file = skill_dir.join("SKILL.md");
    if !skill_file.exists() {
        return None;
    }
    let skill_dir_real = fs::canonicalize(&skill_dir).ok()?;
    let skill_file_real = fs::canonicalize(&skill_file).ok()?;
    if !is_inside_root(root_real, &skill_dir_real)
        || !is_inside_root(root_real, &skill_file_real)
        || !fs::metadata(&skill_file_real).ok()?.is_file()
    {
        return None;
    }
    Some((skill_dir_real, skill_file_real))
}

fn read_bounded_prefix(file_path: &Path, max_bytes: usize) -> Option<String> {
    let mut f = File::open(file_path).ok()?;
    let mut buf = vec![0u8; max_bytes];
    let n = f.read(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf[..n]).into_owned())
}

fn sorted_dir_entries(dir: &Path) -> Option<Vec<String>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        entries.push(entry.file_name().to_string_lossy().into_owned());
    }
    entries.sort_by_key(|a| utf16::units(a));
    Some(entries)
}

fn collect_supporting_files(root_real: &Path, skill_dir_real: &Path, skill_id: &str) -> Vec<Value> {
    let mut results = Vec::new();
    for subdir in ["references", "scripts"] {
        let dir_path = skill_dir_real.join(subdir);
        if !dir_path.exists() {
            continue;
        }
        let Ok(dir_real) = fs::canonicalize(&dir_path) else {
            continue;
        };
        if !is_inside_root(root_real, &dir_real)
            || !fs::metadata(&dir_real).is_ok_and(|m| m.is_dir())
        {
            continue;
        }
        let Some(entries) = sorted_dir_entries(&dir_real) else {
            continue;
        };
        for entry in entries {
            let full_path = dir_real.join(&entry);
            let Ok(entry_real) = fs::canonicalize(&full_path) else {
                continue;
            };
            if !is_inside_root(root_real, &entry_real)
                || !fs::metadata(&entry_real).is_ok_and(|m| m.is_file())
            {
                continue;
            }
            results.push(Value::String(format!(
                ".agents/skills/{skill_id}/{subdir}/{entry}"
            )));
        }
    }
    results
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
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn prop_str(obj: &Value, key: &str) -> Result<String, String> {
    match prop_access(obj, key)? {
        None => Ok("undefined".to_owned()),
        Some(v) => Ok(js_to_string(v)),
    }
}

/// Port of `discoverSkills` (`packages/core/src/skills.ts:144`).
pub fn discover_skills(workdir: String) -> Result<Vec<Value>, String> {
    let Ok(root_real) = fs::canonicalize(&workdir) else {
        return Ok(Vec::new());
    };
    let skills_dir = root_real.join(".agents").join("skills");
    if !skills_dir.exists() {
        return Ok(Vec::new());
    }
    let Ok(skills_dir_real) = fs::canonicalize(&skills_dir) else {
        return Ok(Vec::new());
    };
    if !is_inside_root(&root_real, &skills_dir_real)
        || !fs::metadata(&skills_dir_real).is_ok_and(|m| m.is_dir())
    {
        return Ok(Vec::new());
    }
    let Some(entries) = sorted_dir_entries(&skills_dir_real) else {
        return Ok(Vec::new());
    };

    let mut found = Vec::new();
    for id in entries {
        let Some((_, skill_file_real)) = resolve_skill_paths(&root_real, &id) else {
            continue;
        };
        let Some(prefix) = read_bounded_prefix(&skill_file_real, MAX_FRONTMATTER_BYTES) else {
            continue;
        };
        let (meta, _) = parse_frontmatter(&prefix);
        let name = clamp_single_line(
            meta.get("name").map(String::as_str).unwrap_or(&id),
            MAX_NAME_CHARS,
        );
        let description = clamp_single_line(
            meta.get("description").map(String::as_str).unwrap_or(""),
            MAX_DESCRIPTION_CHARS,
        );
        let mut obj = Map::with_capacity(4);
        obj.insert("id".to_owned(), Value::String(id.clone()));
        obj.insert("name".to_owned(), Value::String(name));
        obj.insert("description".to_owned(), Value::String(description));
        obj.insert(
            "path".to_owned(),
            Value::String(format!(".agents/skills/{id}/SKILL.md")),
        );
        found.push(Value::Object(obj));
    }
    Ok(found)
}

/// Port of `loadSkillDocument` (`packages/core/src/skills.ts:186`).
pub fn load_skill_document(workdir: String, skill_id: String) -> Result<Option<Value>, String> {
    let Ok(root_real) = fs::canonicalize(&workdir) else {
        return Ok(None);
    };
    let Some((skill_dir_real, skill_file_real)) = resolve_skill_paths(&root_real, &skill_id) else {
        return Ok(None);
    };
    let Ok(raw) = fs::read_to_string(&skill_file_real) else {
        return Ok(None);
    };
    let (meta, body) = parse_frontmatter(&raw);
    let name = clamp_single_line(
        meta.get("name").map(String::as_str).unwrap_or(&skill_id),
        MAX_NAME_CHARS,
    );
    let description = clamp_single_line(
        meta.get("description").map(String::as_str).unwrap_or(""),
        MAX_DESCRIPTION_CHARS,
    );
    let supporting_files = collect_supporting_files(&root_real, &skill_dir_real, &skill_id);

    let mut obj = Map::with_capacity(6);
    obj.insert("id".to_owned(), Value::String(skill_id.clone()));
    obj.insert("name".to_owned(), Value::String(name));
    obj.insert("description".to_owned(), Value::String(description));
    obj.insert(
        "path".to_owned(),
        Value::String(format!(".agents/skills/{skill_id}/SKILL.md")),
    );
    obj.insert("body".to_owned(), Value::String(body));
    obj.insert("supportingFiles".to_owned(), Value::Array(supporting_files));
    Ok(Some(Value::Object(obj)))
}

/// Port of `formatSkillCatalogPrompt` (`packages/core/src/skills.ts:219`).
pub fn format_skill_catalog_prompt(skills: Vec<Value>) -> Result<String, String> {
    if skills.is_empty() {
        return Ok(String::new());
    }
    let mut lines = Vec::with_capacity(skills.len() + 1);
    lines.push(
        "Available workspace skills (metadata only; bodies are excluded until explicitly activated):"
            .to_owned(),
    );
    for skill in &skills {
        let desc_val = prop_access(skill, "description")?;
        let desc_len = match desc_val {
            None => {
                return Err(
                    "TypeError: Cannot read properties of undefined (reading 'length')".to_owned(),
                );
            }
            Some(v) if v.is_null() || js::is_undefined(v) => {
                return Err(format!(
                    "TypeError: Cannot read properties of {} (reading 'length')",
                    if v.is_null() { "null" } else { "undefined" }
                ));
            }
            Some(Value::String(s)) => utf16::units(s).len(),
            Some(Value::Array(a)) => a.len(),
            _ => 0,
        };
        let id = prop_str(skill, "id")?;
        let name = prop_str(skill, "name")?;
        if desc_len > 0 {
            let desc = prop_str(skill, "description")?;
            lines.push(format!("- {id} ({name}): {desc}"));
        } else {
            lines.push(format!("- {id} ({name})"));
        }
    }
    Ok(lines.join("\n"))
}

/// Port of `formatActiveSkillBlock` (`packages/core/src/skills.ts:233`).
pub fn format_active_skill_block(skill: Value) -> Result<String, String> {
    let name = prop_str(&skill, "name")?;
    let id = prop_str(&skill, "id")?;
    let body_val = prop_access(&skill, "body")?;
    let sf_val = prop_access(&skill, "supportingFiles")?;

    let mut parts: Vec<Value> = vec![
        Value::String(format!("## Active skill: {name} ({id})")),
        body_val.cloned().unwrap_or_else(js::undefined),
    ];

    let sf_len = match sf_val {
        None => {
            return Err(
                "TypeError: Cannot read properties of undefined (reading 'length')".to_owned(),
            );
        }
        Some(v) if v.is_null() || js::is_undefined(v) => {
            return Err(format!(
                "TypeError: Cannot read properties of {} (reading 'length')",
                if v.is_null() { "null" } else { "undefined" }
            ));
        }
        Some(Value::Array(items)) => items.len(),
        Some(Value::String(s)) => utf16::units(s).len(),
        _ => 0,
    };

    if sf_len > 0 {
        let Some(Value::Array(items)) = sf_val else {
            return Err("TypeError: skill.supportingFiles.map is not a function".to_owned());
        };
        let mut lines = Vec::with_capacity(items.len() + 1);
        lines.push(
            "Supporting files (not preloaded; inspect with read_file only when needed):".to_owned(),
        );
        for item in items {
            lines.push(format!("- {}", js_to_string(item)));
        }
        parts.push(Value::String(lines.join("\n")));
    }

    let mut kept = Vec::new();
    for part in parts {
        if part.is_null() || js::is_undefined(&part) {
            return Err(format!(
                "TypeError: Cannot read properties of {} (reading 'length')",
                if part.is_null() { "null" } else { "undefined" }
            ));
        }
        let len = match &part {
            Value::String(s) => utf16::units(s).len(),
            Value::Array(a) => a.len(),
            _ => 0,
        };
        if len > 0 {
            kept.push(js_to_string(&part));
        }
    }
    Ok(kept.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frontmatter_and_clamping_work() {
        let (meta, body) = parse_frontmatter(
            "---\nname: \"My Skill\"\ndescription: 'Hello   world'\n---\nBody text\n",
        );
        assert_eq!(meta.get("name").map(String::as_str), Some("My Skill"));
        assert_eq!(
            clamp_single_line(meta.get("description").unwrap(), 200),
            "Hello world"
        );
        assert_eq!(body, "Body text");
    }

    #[test]
    fn formats_catalog_and_active_block() {
        let catalog = format_skill_catalog_prompt(vec![
            json!({"id": "a", "name": "Alpha", "description": "Desc"}),
            json!({"id": "b", "name": "Beta", "description": ""}),
        ])
        .unwrap();
        assert!(catalog.contains("- a (Alpha): Desc"));
        assert!(catalog.contains("- b (Beta)"));

        let block = format_active_skill_block(json!({
            "id": "a",
            "name": "Alpha",
            "body": "Do X",
            "supportingFiles": [".agents/skills/a/references/r.md"]
        }))
        .unwrap();
        assert!(block.contains("## Active skill: Alpha (a)"));
        assert!(block.contains("- .agents/skills/a/references/r.md"));
    }
}
