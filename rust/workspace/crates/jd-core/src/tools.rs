//! Native tool implementations and path-escape guards for jd-core.

#![forbid(unsafe_code)]

mod web;

use jd_contracts::{
    ArtifactRef, ArtifactSlice, FileContent, FileEntry, GitDiff, GitFileChange, GitStatus,
    ToolResult,
};
use jd_providers::ToolSchema;
use serde_json::{Value, json};
use std::fs;
use std::path::{Component, Path, PathBuf};
use tokio::process::Command;

pub const DEFAULT_ARTIFACT_SLICE_CHARS: usize = 4_000;
pub const MAX_ARTIFACT_SLICE_CHARS: usize = 12_000;

pub fn slice_artifact(
    r#ref: &ArtifactRef,
    content: &str,
    offset: Option<usize>,
    limit: Option<usize>,
    query: Option<&str>,
) -> ArtifactSlice {
    let off = offset.unwrap_or(0);
    let lim = limit
        .unwrap_or(DEFAULT_ARTIFACT_SLICE_CHARS)
        .clamp(1, MAX_ARTIFACT_SLICE_CHARS);
    let source = if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = q.to_lowercase();
        let matched: Vec<String> = content
            .lines()
            .enumerate()
            .filter(|(_, line)| line.to_lowercase().contains(&lower))
            .map(|(i, line)| format!("L{}: {line}", i + 1))
            .collect();
        if matched.is_empty() {
            format!("(no lines matching \"{q}\")")
        } else {
            matched.join("\n")
        }
    } else {
        content.to_owned()
    };

    let chars: Vec<char> = source.chars().collect();
    let start = off.min(chars.len());
    let end = (start + lim).min(chars.len());
    let slice: String = chars[start..end].iter().collect();
    let has_more = end < chars.len();
    ArtifactSlice {
        id: r#ref.id.clone(),
        tool_name: r#ref.tool_name.clone(),
        total_chars: r#ref.total_chars,
        total_lines: r#ref.total_lines,
        offset: off,
        limit: lim,
        content: slice,
        has_more,
    }
}

pub fn native_tool_schemas() -> Vec<ToolSchema> {
    vec![
        ToolSchema {
            name: "read_file".into(),
            description: "Read the contents of a file inside the workspace.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Workspace-relative or absolute path inside the workspace." }
                },
                "required": ["path"]
            }),
        },
        ToolSchema {
            name: "write_file".into(),
            description: "Create or overwrite a file inside the workspace.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }),
        },
        ToolSchema {
            name: "edit_file".into(),
            description: "Replace the first occurrence of oldString with newString in a workspace file.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "oldString": { "type": "string" },
                    "newString": { "type": "string" }
                },
                "required": ["path", "oldString", "newString"]
            }),
        },
        ToolSchema {
            name: "glob".into(),
            description: "List files in the workspace (optionally under a relative directory or substring filter).".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Optional filename/path substring or glob pattern." },
                    "path": { "type": "string", "description": "Optional relative directory inside workspace." }
                }
            }),
        },
        ToolSchema {
            name: "grep".into(),
            description: "Search text across files in the workspace.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Substring or regex to search for." },
                    "path": { "type": "string", "description": "Optional relative path inside workspace." }
                },
                "required": ["pattern"]
            }),
        },
        ToolSchema {
            name: "bash".into(),
            description: "Execute a shell command in the workspace directory.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "timeoutMs": { "type": "integer", "minimum": 1, "default": 120000 }
                },
                "required": ["command"]
            }),
        },
        ToolSchema {
            name: "web_fetch".into(),
            description: "Fetch the text body of an HTTP(S) URL.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 120000 }
                },
                "required": ["url"]
            }),
        },
        ToolSchema {
            name: "read_artifact".into(),
            description: "Inspect a bounded slice or search matching lines inside a truncated tool-output artifact from this session.".into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "artifact_id": { "type": "string" },
                    "offset": { "type": "integer" },
                    "limit": { "type": "integer" },
                    "query": { "type": "string" }
                },
                "required": ["artifact_id"]
            }),
        },
    ]
}

fn walk_files(root: &Path, dir: &Path, out: &mut Vec<String>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.filter_map(Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= limit {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if matches!(name.as_str(), ".git" | "node_modules" | "target" | "dist") {
            continue;
        }
        // DirEntry::file_type does not follow symlinks. Skip links and special files.
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            walk_files(root, &path, out, limit);
        } else if kind.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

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
        match fs::canonicalize(&probe) {
            Ok(c) => {
                resolved = Some(c);
                break;
            }
            // Only walk up genuinely missing paths. A dangling link can point
            // outside the workdir even when its destination does not exist yet.
            Err(err)
                if err.kind() == std::io::ErrorKind::NotFound
                    && fs::symlink_metadata(&probe)
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => {}
            Err(err) => return Err(format!("Cannot resolve session path: {err}")),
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

// The turn loop cancels tools by dropping their futures. Kill the whole
// process group, including pipeline workers that still hold our output pipes.
#[cfg(unix)]
pub(crate) struct ProcessGroup(Option<rustix::process::Pid>);
#[cfg(unix)]
impl ProcessGroup {
    pub(crate) fn new(child: &tokio::process::Child) -> Self {
        Self(
            child
                .id()
                .and_then(|pid| rustix::process::Pid::from_raw(pid as i32)),
        )
    }
}
#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Some(group) = self.0 {
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
        }
    }
}

async fn run_shell(workdir: &str, command: &str) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    let mut cmd = Command::new("bash");
    cmd.kill_on_drop(true)
        .arg("-lc")
        .arg(command)
        .current_dir(workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd.spawn()?;
    #[cfg(unix)]
    let mut group = ProcessGroup::new(&child);
    let output = child.wait_with_output().await?;
    #[cfg(unix)]
    {
        group.0 = None;
    }
    Ok(output)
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
        "glob" => {
            let sub = input.get("path").and_then(Value::as_str).unwrap_or("");
            let pattern = input.get("pattern").and_then(Value::as_str).unwrap_or("");
            let needle = pattern
                .trim_matches('*')
                .trim_start_matches("**/")
                .trim_start_matches("./");
            match resolve_within(workdir, sub) {
                Ok(dir) => {
                    let base = fs::canonicalize(workdir).unwrap_or_else(|_| PathBuf::from(workdir));
                    let mut files = Vec::new();
                    walk_files(&base, &dir, &mut files, 500);
                    if !needle.is_empty() {
                        files.retain(|f| f.contains(needle));
                    }
                    ToolResult {
                        content: if files.is_empty() {
                            "(no matching files)".into()
                        } else {
                            files.join("\n")
                        },
                        is_error: false,
                    }
                }
                Err(e) => ToolResult {
                    content: e,
                    is_error: true,
                },
            }
        }
        "grep" => {
            let pattern = input.get("pattern").and_then(Value::as_str).unwrap_or("");
            let sub = input.get("path").and_then(Value::as_str).unwrap_or("");
            if pattern.is_empty() {
                return ToolResult {
                    content: "pattern is required".into(),
                    is_error: true,
                };
            }
            match resolve_within(workdir, sub) {
                Ok(target) => {
                    let base = fs::canonicalize(workdir).unwrap_or_else(|_| PathBuf::from(workdir));
                    let mut files = Vec::new();
                    if target.is_file() {
                        if let Ok(rel) = target.strip_prefix(&base) {
                            files.push(rel.to_string_lossy().replace('\\', "/"));
                        }
                    } else {
                        walk_files(&base, &target, &mut files, 400);
                    }
                    let lower = pattern.to_lowercase();
                    let mut hits = Vec::new();
                    for rel in files {
                        if hits.len() >= 100 {
                            break;
                        }
                        let Ok(path) = resolve_within(workdir, &rel) else {
                            continue;
                        };
                        if !path.is_file() {
                            continue;
                        }
                        let Ok(text) = fs::read_to_string(path) else {
                            continue;
                        };
                        for (idx, line) in text.lines().enumerate() {
                            if line.to_lowercase().contains(&lower) {
                                hits.push(format!("{rel}:{}: {}", idx + 1, line.trim()));
                                if hits.len() >= 100 {
                                    break;
                                }
                            }
                        }
                    }
                    ToolResult {
                        content: if hits.is_empty() {
                            "(no matches)".into()
                        } else {
                            hits.join("\n")
                        },
                        is_error: false,
                    }
                }
                Err(e) => ToolResult {
                    content: e,
                    is_error: true,
                },
            }
        }
        "bash" => {
            let command = input.get("command").and_then(Value::as_str).unwrap_or("");
            let timeout_ms = input
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .filter(|ms| *ms > 0)
                .unwrap_or(120_000);
            let limit = std::time::Duration::from_millis(timeout_ms);
            match tokio::time::timeout(limit, run_shell(workdir, command)).await {
                Ok(Ok(out)) => {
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
                Err(_) => ToolResult {
                    content: format!("Command timed out after {timeout_ms}ms and was terminated."),
                    is_error: true,
                },
                Ok(Err(e)) => ToolResult {
                    content: format!("Failed to run bash: {e}"),
                    is_error: true,
                },
            }
        }
        "web_fetch" => {
            let url = input.get("url").and_then(Value::as_str).unwrap_or("");
            web::execute(url, input.get("timeoutMs").and_then(Value::as_u64)).await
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
