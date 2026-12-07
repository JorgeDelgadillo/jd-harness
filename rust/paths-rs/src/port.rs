//! The Rust port of `packages/core/src/paths.ts`.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Component, Path, PathBuf};

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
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
    let mut out = PathBuf::new();
    for c in stack {
        out.push(c.as_os_str());
    }
    if out.as_os_str().is_empty() {
        out.push("/");
    }
    out
}

fn session_root(workdir: &str) -> Result<PathBuf, String> {
    let target = if workdir.is_empty() { "." } else { workdir };
    fs::canonicalize(target).map_err(|e| format!("Session workdir is not accessible: {e}"))
}

/// Port of `resolveWithin` (`packages/core/src/paths.ts:23`).
pub fn resolve_within(root: String, input: String) -> Result<String, String> {
    let base = session_root(&root)?;
    let joined = if input.is_empty() {
        base.clone()
    } else if Path::new(&input).is_absolute() {
        PathBuf::from(&input)
    } else {
        base.join(&input)
    };
    let target = normalize_lexical(&joined);

    let mut probe = target.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut resolved: Option<PathBuf> = None;

    loop {
        if let Ok(canon) = fs::canonicalize(&probe) {
            resolved = Some(canon);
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
            for part in tail.into_iter().rev() {
                r.push(part);
            }
            r
        }
    };

    let base_str = base.to_string_lossy();
    let canon_str = canonical.to_string_lossy();
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if base_str.ends_with(sep) {
        base_str.to_string()
    } else {
        format!("{base_str}{sep}")
    };
    if canon_str != base_str && !canon_str.starts_with(&prefix) {
        return Err("Path escapes the session workdir".to_owned());
    }
    Ok(canon_str.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_inside_and_rejects_escape() {
        let tmp = std::env::temp_dir().to_string_lossy().into_owned();
        let ok = resolve_within(tmp.clone(), "sub/file.txt".into()).unwrap();
        assert!(ok.ends_with("sub/file.txt"));
        assert!(resolve_within(tmp, "../../etc/passwd".into()).is_err());
    }
}
