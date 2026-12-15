//! Workspace skill discovery and lazy loading under `<workdir>/.agents/skills/`.
//! Typed Rust module matching the `rust-anything`-gated `skills-rs` semantics.

#![forbid(unsafe_code)]

use jd_contracts::SkillInfo;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_NAME_CHARS: usize = 80;
const MAX_DESCRIPTION_CHARS: usize = 200;
const MAX_FRONTMATTER_BYTES: usize = 4096;

#[derive(Debug, Clone)]
pub struct LoadedSkill {
    pub info: SkillInfo,
    pub body: String,
    pub supporting_files: Vec<String>,
}

fn is_valid_skill_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_inside_root(root_real: &Path, target_real: &Path) -> bool {
    target_real != root_real && target_real.starts_with(root_real)
}

fn parse_frontmatter(raw: &str) -> (HashMap<String, String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (HashMap::new(), normalized.trim().to_owned());
    };
    let Some(end_rel) = rest.find("\n---\n") else {
        return (HashMap::new(), normalized.trim().to_owned());
    };
    let header = &rest[..end_rel];
    let body = rest[end_rel + 5..].trim().to_owned();
    let mut meta = HashMap::new();
    for line in header.split('\n') {
        let Some(colon) = line.find(':') else {
            continue;
        };
        if colon == 0 {
            continue;
        }
        let key = line[..colon].trim().to_lowercase();
        let mut value = line[colon + 1..].trim();
        if (value.starts_with('"') && value.ends_with('"') && value.len() >= 2)
            || (value.starts_with('\'') && value.ends_with('\'') && value.len() >= 2)
        {
            value = value[1..value.len() - 1].trim();
        }
        if !key.is_empty() && !value.is_empty() {
            meta.insert(key, value.to_owned());
        }
    }
    (meta, body)
}

fn clamp_single_line(value: &str, max_chars: usize) -> String {
    let single: String = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.chars().count() <= max_chars {
        single
    } else {
        let clipped: String = single.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{clipped}…")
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

pub fn discover_skills(workdir: &str) -> Vec<SkillInfo> {
    let Ok(root_real) = fs::canonicalize(workdir) else {
        return Vec::new();
    };
    let skills_dir = root_real.join(".agents").join("skills");
    let Ok(skills_dir_real) = fs::canonicalize(&skills_dir) else {
        return Vec::new();
    };
    if !is_inside_root(&root_real, &skills_dir_real)
        || !fs::metadata(&skills_dir_real).is_ok_and(|m| m.is_dir())
    {
        return Vec::new();
    }
    let Ok(rd) = fs::read_dir(&skills_dir_real) else {
        return Vec::new();
    };
    let mut entries: Vec<String> = rd
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    entries.sort();

    let mut found = Vec::new();
    for id in entries {
        let Some((_, skill_file_real)) = resolve_skill_paths(&root_real, &id) else {
            continue;
        };
        let Ok(mut f) = File::open(&skill_file_real) else {
            continue;
        };
        let mut buf = vec![0u8; MAX_FRONTMATTER_BYTES];
        let Ok(n) = f.read(&mut buf) else {
            continue;
        };
        let prefix = String::from_utf8_lossy(&buf[..n]);
        let (meta, _) = parse_frontmatter(&prefix);
        let name = clamp_single_line(
            meta.get("name").map(String::as_str).unwrap_or(&id),
            MAX_NAME_CHARS,
        );
        let description = clamp_single_line(
            meta.get("description").map(String::as_str).unwrap_or(""),
            MAX_DESCRIPTION_CHARS,
        );
        found.push(SkillInfo {
            id: id.clone(),
            name,
            description,
            path: format!(".agents/skills/{id}/SKILL.md"),
        });
    }
    found
}

pub fn load_skill_document(workdir: &str, skill_id: &str) -> Option<LoadedSkill> {
    let root_real = fs::canonicalize(workdir).ok()?;
    let (skill_dir_real, skill_file_real) = resolve_skill_paths(&root_real, skill_id)?;
    let raw = fs::read_to_string(&skill_file_real).ok()?;
    let (meta, body) = parse_frontmatter(&raw);
    let name = clamp_single_line(
        meta.get("name").map(String::as_str).unwrap_or(skill_id),
        MAX_NAME_CHARS,
    );
    let description = clamp_single_line(
        meta.get("description").map(String::as_str).unwrap_or(""),
        MAX_DESCRIPTION_CHARS,
    );

    let mut supporting_files = Vec::new();
    for subdir in ["references", "scripts"] {
        let dir_path = skill_dir_real.join(subdir);
        let Ok(dir_real) = fs::canonicalize(&dir_path) else {
            continue;
        };
        if !is_inside_root(&root_real, &dir_real)
            || !fs::metadata(&dir_real).is_ok_and(|m| m.is_dir())
        {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir_real) else {
            continue;
        };
        let mut entries: Vec<String> = rd
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        entries.sort();
        for entry in entries {
            let Ok(entry_real) = fs::canonicalize(dir_real.join(&entry)) else {
                continue;
            };
            if is_inside_root(&root_real, &entry_real)
                && fs::metadata(&entry_real).is_ok_and(|m| m.is_file())
            {
                supporting_files.push(format!(".agents/skills/{skill_id}/{subdir}/{entry}"));
            }
        }
    }

    Some(LoadedSkill {
        info: SkillInfo {
            id: skill_id.to_owned(),
            name,
            description,
            path: format!(".agents/skills/{skill_id}/SKILL.md"),
        },
        body,
        supporting_files,
    })
}

pub fn format_active_skill_block(skill: &LoadedSkill) -> String {
    let mut parts = vec![format!(
        "## Active skill: {} ({})",
        skill.info.name, skill.info.id
    )];
    if !skill.body.is_empty() {
        parts.push(skill.body.clone());
    }
    if !skill.supporting_files.is_empty() {
        let mut lines = vec![
            "Supporting files (not preloaded; inspect with read_file only when needed):".to_owned(),
        ];
        for f in &skill.supporting_files {
            lines.push(format!("- {f}"));
        }
        parts.push(lines.join("\n"));
    }
    parts.join("\n\n")
}
