//! Pure-Rust workspace automation CLI replacing `scripts/*.mjs`.
//! Subcommands: `version-check`, `smoke-core`, `changelog-check`.

#![forbid(unsafe_code)]

use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Parser)]
#[command(name = "jd-xtask", about = "Rust workspace automation for jd-harness")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Verify Cargo.toml workspace version matches Tauri and package.json versions.
    VersionCheck {
        #[arg(long, default_value = ".")]
        root: PathBuf,
    },
    /// Run black-box JSON-Lines stdio smoke test against a jd-core binary.
    SmokeCore {
        #[arg(long)]
        bin: PathBuf,
    },
}

fn check_versions(root: &Path) -> Result<String, String> {
    let pkg_path = root.join("package.json");
    let pkg_text = fs::read_to_string(&pkg_path).map_err(|e| e.to_string())?;
    let pkg: Value = serde_json::from_str(&pkg_text).map_err(|e| e.to_string())?;
    let version = pkg
        .get("version")
        .and_then(Value::as_str)
        .ok_or("missing version in package.json")?
        .to_owned();

    let ws_cargo = fs::read_to_string(root.join("rust/workspace/Cargo.toml"))
        .map_err(|e| e.to_string())?;
    if !ws_cargo.contains(&format!("version = \"{version}\"")) {
        return Err(format!(
            "rust/workspace/Cargo.toml does not match package.json version {version}"
        ));
    }

    let tauri_cargo = fs::read_to_string(root.join("apps/desktop/src-tauri/Cargo.toml"))
        .map_err(|e| e.to_string())?;
    if !tauri_cargo.contains(&format!("version = \"{version}\"")) {
        return Err(format!(
            "apps/desktop/src-tauri/Cargo.toml does not match version {version}"
        ));
    }
    Ok(version)
}

fn smoke_core(bin: &Path) -> Result<(), String> {
    let tmp = std::env::temp_dir().join(format!("jd-xtask-smoke-{}", std::process::id()));
    let home = tmp.join("home");
    let workdir = tmp.join("work");
    fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    fs::create_dir_all(&workdir).map_err(|e| e.to_string())?;

    let mut child = Command::new(bin)
        .env("JD_HOME", &home)
        .env("JD_WORKDIR", &workdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", bin.display()))?;

    let mut stdin = child.stdin.take().ok_or("missing stdin")?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;
    let mut reader = BufReader::new(stdout);

    let mut read_msg = || -> Result<Value, String> {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("unexpected EOF from jd-core".into());
        }
        serde_json::from_str(&line).map_err(|e| format!("non-JSON line: {e}"))
    };

    let ready = read_msg()?;
    if ready.get("event").and_then(Value::as_str) != Some("core.ready") {
        return Err(format!("expected core.ready, got {ready}"));
    }

    let req = json!({"kind": "request", "id": "1", "method": "session.create", "params": {"title": "xtask-smoke"}});
    writeln!(stdin, "{req}").map_err(|e| e.to_string())?;
    stdin.flush().map_err(|e| e.to_string())?;

    // Expect session.created event and response id=1
    let mut got_response = false;
    for _ in 0..4 {
        let msg = read_msg()?;
        if msg.get("kind").and_then(Value::as_str) == Some("response")
            && msg.get("id").and_then(Value::as_str) == Some("1")
        {
            if msg.get("error").is_some() {
                return Err(format!("session.create failed: {msg}"));
            }
            got_response = true;
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&tmp);

    if !got_response {
        return Err("did not receive response for session.create".into());
    }
    Ok(())
}

fn main() {
    let cli = Cli::parse();
    let res = match cli.cmd {
        Cmd::VersionCheck { root } => check_versions(&root).map(|v| {
            println!("VERSION CHECK: PASS ({v})");
        }),
        Cmd::SmokeCore { bin } => smoke_core(&bin).map(|()| {
            println!("XTASK SMOKE CORE: PASS");
        }),
    };
    if let Err(err) = res {
        eprintln!("jd-xtask failed: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_subcommands() {
        let parsed = Cli::try_parse_from(["jd-xtask", "version-check"]).unwrap();
        assert!(matches!(parsed.cmd, Cmd::VersionCheck { .. }));
    }
}
