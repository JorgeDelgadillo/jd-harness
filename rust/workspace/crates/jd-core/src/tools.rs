//! Native tool implementations and path-escape guards for jd-core.

#![forbid(unsafe_code)]

use jd_contracts::{FileContent, FileEntry, GitDiff, GitFileChange, GitStatus, ToolResult};
use serde_json::Value;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tokio::process::Command;

pub fn resolve_within(root: &str, input: &str) -> std::result::Result<PathBuf, String> {
    let base = fs::canonicalize(if root.is_empty() { "." } else { root })
        .map_err(|e| format!("Session workdir is not accessible: {e}"))?;
    let joined = if input.is_empty() {
        base.clone()
    } else if Path::new(input).is_absolute() {
        PathBuf::from(input)
    } else {
        base.join(input)
    };

    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in joined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                } else if !matches!(stack.last(), Some(Component::RootDir)) {
                    stack.push(comp);
                }
            }
            other => stack.push(other),
        }
    }
    let target: PathBuf = stack.iter().collect();

    let mut probe = target.clone();
    let mut tail = Vec::new();
    let mut resolved = None;
    loop {
        if let Ok(c) = fs::canonicalize(&probe) {
            resolved = Some(c);
            break;
        }
        let Some(parent) = probe.parent() else {
            break;
        };
        if parent == probe {
            break;
        }
        if let Some(name) = probe.file_name() {
            tail.push(name.to_os_string());
        }
        probe = parent.to_path_buf();
    }

    let canonical = match resolved {
        None => target,
        Some(mut r) => {
            for p in tail.into_iter().rev() {
                r.push(p);
            }
            r
        }
    };
    if canonical != base && !canonical.starts_with(&base) {
        return Err("Path escapes the session workdir".to_owned());
    }
    Ok(canonical)
}

pub async fn execute_native_tool(workdir: &str, name: &str, input: &Value) -> ToolResult {
    match name {
        "read_file" => {
            let rel = input.get("path").and_then(Value::as_str).unwrap_or("");
            match resolve_within(workdir, rel).and_then(|p| {
                fs::read_to_string(&p).map_err(|e| format!("Failed to read {rel}: {e}"))
            }) {
                Ok(content) => ToolResult {
                    content,
                    is_error: false,
                },
                Err(e) => ToolResult {
                    content: e,
                    is_error: true,
                },
            }
        }
        "write_file" => {
            let rel = input.get("path").and_then(Value::as_str).unwrap_or("");
            let body = input.get("content").and_then(Value::as_str).unwrap_or("");
            match resolve_within(workdir, rel).and_then(|p| {
                if let Some(parent) = p.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::write(&p, body).map_err(|e| format!("Failed to write {rel}: {e}"))
            }) {
                Ok(()) => ToolResult {
                    content: format!("Wrote {} bytes to {rel}", body.len()),
                    is_error: false,
                },
                Err(e) => ToolResult {
                    content: e,
                    is_error: true,
                },
            }
        }
        "edit_file" => {
            let rel = input.get("path").and_then(Value::as_str).unwrap_or("");
            let old = input.get("oldString").and_then(Value::as_str).unwrap_or("");
            let new = input.get("newString").and_then(Value::as_str).unwrap_or("");
            match resolve_within(workdir, rel).and_then(|p| {
                let text = fs::read_to_string(&p).map_err(|e| e.to_string())?;
                if !text.contains(old) {
                    return Err(format!("oldString not found in {rel}"));
                }
                let updated = text.replacen(old, new, 1);
                fs::write(&p, updated).map_err(|e| e.to_string())
            }) {
                Ok(()) => ToolResult {
                    content: format!("Edited {rel}"),
                    is_error: false,
                },
                Err(e) => ToolResult {
                    content: e,
                    is_error: true,
                },
            }
        }
        "bash" => {
            let command = input.get("command").and_then(Value::as_str).unwrap_or("");
            match Command::new("bash")
                .arg("-lc")
                .arg(command)
                .current_dir(workdir)
                .output()
                .await
            {
                Ok(out) => {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    let combined = if stderr.is_empty() {
                        stdout.into_owned()
                    } else if stdout.is_empty() {
                        stderr.into_owned()
                    } else {
                        format!("{stdout}\n{stderr}")
                    };
                    ToolResult {
                        content: combined,
                        is_error: !out.status.success(),
                    }
                }
                Err(e) => ToolResult {
                    content: format!("Failed to run bash: {e}"),
                    is_error: true,
                },
            }
        }
        "web_fetch" => {
            let url = input.get("url").and_then(Value::as_str).unwrap_or("");
            match reqwest::get(url).await {
                Ok(resp) => match resp.text().await {
                    Ok(body) => ToolResult {
                        content: body.chars().take(16_000).collect(),
                        is_error: false,
                    },
                    Err(e) => ToolResult {
                        content: e.to_string(),
                        is_error: true,
                    },
                },
                Err(e) => ToolResult {
                    content: e.to_string(),
                    is_error: true,
                },
            }
        }
        _ => ToolResult {
            content: format!("Unknown tool: {name}"),
            is_error: true,
        },
    }
}

pub fn list_workspace_files(
    workdir: &str,
    rel: Option<&str>,
) -> std::result::Result<Vec<FileEntry>, String> {
    let dir = resolve_within(workdir, rel.unwrap_or(""))?;
    let base = fs::canonicalize(workdir).map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || name == "node_modules" || name == "target" {
            continue;
        }
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        let full = entry.path();
        let rel_path = full
            .strip_prefix(&base)
            .unwrap_or(&full)
            .to_string_lossy()
            .replace('\\', "/");
        entries.push(FileEntry {
            name,
            path: rel_path,
            kind: if meta.is_dir() {
                "directory".into()
            } else {
                "file".into()
            },
            size: if meta.is_file() {
                Some(meta.len())
            } else {
                None
            },
        });
    }
    entries.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

pub fn read_workspace_file(workdir: &str, rel: &str) -> std::result::Result<FileContent, String> {
    let path = resolve_within(workdir, rel)?;
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let binary = bytes.iter().take(8000).any(|&b| b == 0);
    if binary {
        return Ok(FileContent {
            path: rel.to_owned(),
            content: String::new(),
            truncated: false,
            binary: true,
        });
    }
    const MAX_BYTES: usize = 256 * 1024;
    let truncated = bytes.len() > MAX_BYTES;
    let slice = if truncated {
        &bytes[..MAX_BYTES]
    } else {
        &bytes
    };
    Ok(FileContent {
        path: rel.to_owned(),
        content: String::from_utf8_lossy(slice).into_owned(),
        truncated,
        binary: false,
    })
}

pub async fn git_status(workdir: &str) -> GitStatus {
    let Ok(out) = Command::new("git")
        .args(["status", "--porcelain=v1", "-b", "--untracked-files=all"])
        .current_dir(workdir)
        .output()
        .await
    else {
        return GitStatus {
            available: false,
            is_repo: false,
            branch: None,
            files: vec![],
            error: Some("git is not installed".into()),
        };
    };
    if !out.status.success() {
        return GitStatus {
            available: true,
            is_repo: false,
            branch: None,
            files: vec![],
            error: Some(String::from_utf8_lossy(&out.stderr).trim().to_owned()),
        };
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut branch = None;
    let mut files = Vec::new();
    for raw in text.lines() {
        if let Some(rest) = raw.strip_prefix("## ") {
            let b = rest.trim().split("...").next().unwrap_or("");
            branch = Some(b.strip_prefix("No commits yet on ").unwrap_or(b).to_owned());
            continue;
        }
        if raw.len() < 4 {
            continue;
        }
        let idx = &raw[0..1];
        let wt = &raw[1..2];
        let mut p = &raw[3..];
        if let Some(pos) = p.find(" -> ") {
            p = &p[pos + 4..];
        }
        let untracked = idx == "?" && wt == "?";
        files.push(GitFileChange {
            path: p.to_owned(),
            index_status: idx.to_owned(),
            worktree_status: wt.to_owned(),
            staged: !untracked && idx != " ",
            unstaged: untracked || wt != " ",
            untracked,
        });
    }
    GitStatus {
        available: true,
        is_repo: true,
        branch,
        files,
        error: None,
    }
}

pub async fn git_diff(workdir: &str, path: &str, staged: bool) -> GitDiff {
    let mut args = vec!["diff"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    args.push(path);
    let out = Command::new("git")
        .args(&args)
        .current_dir(workdir)
        .output()
        .await;
    let diff = out
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let truncated = diff.len() > 200_000;
    GitDiff {
        path: path.to_owned(),
        diff: if truncated {
            diff.chars().take(200_000).collect()
        } else {
            diff
        },
        staged,
        truncated,
    }
}
