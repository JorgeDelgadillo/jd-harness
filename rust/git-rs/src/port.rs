//! The Rust port of `packages/core/src/git.ts`.

#![forbid(unsafe_code)]

use crate::{js, utf16};
use serde_json::{Map, Value};

fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Port of `parseGitStatus` (`packages/core/src/git.ts:35`).
pub fn parse_git_status(output: String) -> Result<Value, String> {
    let mut branch: Option<String> = None;
    let mut files: Vec<Value> = Vec::new();

    for raw in output.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(rest) = line.strip_prefix("## ") {
            let header = js_trim(rest);
            let b = header.split("...").next().unwrap_or(header);
            let b = b.strip_prefix("No commits yet on ").unwrap_or(b);
            branch = Some(b.to_owned());
            continue;
        }
        let units = utf16::units(line);
        if units.len() < 3 {
            continue;
        }
        let index_units = utf16::slice_units(&units, 0, 1);
        let worktree_units = utf16::slice_units(&units, 1, 2);
        let mut path_units = utf16::slice_units(&units, 3, units.len());
        let arrow: Vec<u16> = " -> ".encode_utf16().collect();
        if let Some(pos) = utf16::index_of(path_units, &arrow, 0) {
            path_units = &path_units[pos + 4..];
        }

        let is_q = |u: &[u16]| u == [b'?' as u16];
        let is_sp = |u: &[u16]| u == [b' ' as u16];
        let untracked = is_q(index_units) && is_q(worktree_units);
        let staged = !untracked && !is_sp(index_units);
        let unstaged = untracked || !is_sp(worktree_units);

        let mut file = Map::with_capacity(6);
        file.insert("path".to_owned(), js::utf16_string(path_units));
        file.insert("indexStatus".to_owned(), js::utf16_string(index_units));
        file.insert(
            "worktreeStatus".to_owned(),
            js::utf16_string(worktree_units),
        );
        file.insert("untracked".to_owned(), Value::Bool(untracked));
        file.insert("staged".to_owned(), Value::Bool(staged));
        file.insert("unstaged".to_owned(), Value::Bool(unstaged));
        files.push(Value::Object(file));
    }

    let mut out = Map::with_capacity(5);
    out.insert("available".to_owned(), Value::Bool(true));
    out.insert("isRepo".to_owned(), Value::Bool(true));
    out.insert(
        "branch".to_owned(),
        branch.map(Value::String).unwrap_or(Value::Null),
    );
    out.insert("files".to_owned(), Value::Array(files));
    out.insert("error".to_owned(), Value::Null);
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_branch_and_porcelain_entries() {
        let status = parse_git_status(
            "## main...origin/main\n M src/a.ts\n?? new.txt\nR  old.ts -> renamed.ts\n".into(),
        )
        .unwrap();
        assert_eq!(status["branch"], json!("main"));
        let files = status["files"].as_array().unwrap();
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["path"], json!("src/a.ts"));
        assert_eq!(files[0]["unstaged"], json!(true));
        assert_eq!(files[1]["untracked"], json!(true));
        assert_eq!(files[2]["path"], json!("renamed.ts"));
        assert_eq!(files[2]["staged"], json!(true));
    }
}
