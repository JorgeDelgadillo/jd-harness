//! Each probe or turn owns a private stdio connection to an installed agent.
use super::*;
use std::{env, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

pub(super) fn binary(agent: AgentBackend) -> Option<PathBuf> {
    let (name, override_key) = match agent {
        AgentBackend::Codex => ("codex", "JD_CODEX_BIN"),
        AgentBackend::Claude => ("claude", "JD_CLAUDE_BIN"),
        AgentBackend::Antigravity => ("agy", "JD_AGY_BIN"),
        _ => return None,
    };
    if let Some(path) = env::var_os(override_key) {
        let path = PathBuf::from(path);
        return (path.is_absolute() && path.is_file()).then_some(path);
    }
    let mut dirs = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect::<Vec<_>>();
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        dirs.extend([
            home.join(".local/bin"),
            home.join(".npm-global/bin"),
            home.join(".volta/bin"),
        ]);
    }
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    dirs.into_iter().map(|p| p.join(name)).find(|p| p.is_file())
}

fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("CLAUDECODE")
        .env_remove("CODEX_THREAD_ID");
    if let Some(home) = env::var_os("HOME") {
        cmd.current_dir(home);
    }
    // AppImage libraries belong to the desktop process, not the CLI.
    if env::var_os("APPIMAGE").is_some() || env::var_os("APPDIR").is_some() {
        for key in [
            "LD_LIBRARY_PATH",
            "LD_PRELOAD",
            "APPDIR",
            "APPIMAGE",
            "GIO_MODULE_DIR",
            "GSETTINGS_SCHEMA_DIR",
        ] {
            cmd.env_remove(key);
        }
    }
    if let Some(dir) = path.parent() {
        let path = env::var_os("PATH").unwrap_or_default();
        if let Ok(path) =
            env::join_paths(std::iter::once(dir.to_owned()).chain(env::split_paths(&path)))
        {
            cmd.env("PATH", path);
        }
    }
    cmd
}

async fn probe(path: &Path, args: &[&str]) -> Option<std::process::Output> {
    timeout(Duration::from_secs(6), command(path).args(args).output())
        .await
        .ok()?
        .ok()
}

pub(super) async fn status(agent: AgentBackend) -> Value {
    let mut out =
        json!({"available":false,"authenticated":null,"version":null,"models":[],"error":null});
    let Some(path) = binary(agent) else {
        out["error"] = json!(format!(
            "{} was not found. Install the CLI and restart the app.",
            agent.as_str()
        ));
        return out;
    };
    let Some(version) = probe(&path, &["--version"])
        .await
        .filter(|x| x.status.success())
    else {
        out["error"] = json!("The CLI did not respond to --version.");
        return out;
    };
    out["available"] = json!(true);
    out["version"] = json!(
        String::from_utf8_lossy(&version.stdout)
            .trim()
            .chars()
            .take(80)
            .collect::<String>()
    );
    let auth = if agent == AgentBackend::Antigravity {
        probe(&path, &["login", "--status"])
            .await
            .and_then(|x| match x.status.code() {
                Some(0) => Some(true),
                Some(1) => Some(false),
                _ => None,
            })
    } else if agent == AgentBackend::Codex {
        probe(&path, &["login", "status"])
            .await
            .map(|x| x.status.success())
    } else {
        probe(&path, &["auth", "status", "--json"])
            .await
            .and_then(|x| serde_json::from_slice::<Value>(&x.stdout).ok())
            .and_then(|x| x["loggedIn"].as_bool())
    };
    out["authenticated"] = json!(auth);
    if auth == Some(false) {
        return out;
    }
    let models = async {
        if agent == AgentBackend::Antigravity {
            let output = probe(&path, &["models"])
                .await
                .filter(|x| x.status.success())
                .ok_or("Model discovery failed")?;
            return antigravity::models(&String::from_utf8_lossy(&output.stdout));
        }
        let mut cli = Process::start(&path, agent, None, None)?;
        let init = cli.initialize(agent).await?;
        let (items, key, label) = if agent == AgentBackend::Codex {
            let data = cli.rpc(2, "model/list", json!({"limit":100})).await?;
            (data["data"].clone(), "model", "displayName")
        } else {
            (init["models"].clone(), "value", "displayName")
        };
        let models = items
            .as_array()
            .ok_or("Invalid model list")?
            .iter()
            .filter_map(|item| {
                let id = item[key].as_str().or_else(|| item["id"].as_str())?;
                if id.is_empty() || id == "default" || item["hidden"] == true {
                    return None;
                }
                Some(json!({
                    "id":id, "name":item[label].as_str().unwrap_or(id),
                    "contextLength":null, "inputPricePerMTok":null, "outputPricePerMTok":null
                }))
            })
            .collect::<Vec<_>>();
        Ok::<_, String>(models)
    };
    match timeout(Duration::from_secs(12), models).await {
        Ok(Ok(list)) => out["models"] = json!(list),
        _ => out["error"] = json!("Could not load models. The CLI default is still available."),
    }
    out
}

pub(super) struct Process {
    #[cfg(unix)]
    _group: tools::ProcessGroup,
    acp: bool,
    child: Child,
    input: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Process {
    pub fn start(
        path: &Path,
        agent: AgentBackend,
        session: Option<&jd_contracts::Session>,
        remote: Option<&str>,
    ) -> Result<Self, String> {
        let mut cmd = command(path);
        if let Some(session) = session {
            cmd.current_dir(&session.workdir);
        }
        if agent == AgentBackend::Antigravity {
            cmd.args(["acp", "--disable-telemetry"]);
        } else if agent == AgentBackend::Codex {
            cmd.arg("app-server");
        } else {
            cmd.args([
                "--print",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--permission-prompt-tool",
                "stdio",
            ]);
            if session.is_none() {
                cmd.arg("--strict-mcp-config");
            }
            if let Some(model) = session.and_then(|s| s.cli_model.as_ref()) {
                cmd.arg("--model").arg(model);
            }
            if let Some(id) = remote {
                cmd.arg("--resume").arg(id);
            }
        }
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Unable to start {}: {e}", agent.as_str()))?;
        Ok(Self {
            #[cfg(unix)]
            _group: tools::ProcessGroup::new(&child),
            input: child.stdin.take().ok_or("Missing stdin")?,
            lines: BufReader::new(child.stdout.take().ok_or("Missing stdout")?).lines(),
            acp: agent == AgentBackend::Antigravity,
            child,
        })
    }

    // Let the CLI flush its conversation files before a subsequent resume.
    pub async fn finish(mut self) {
        drop(self.input);
        let _ = timeout(Duration::from_secs(1), self.child.wait()).await;
    }

    pub async fn send(&mut self, mut v: Value) -> Result<(), String> {
        if self.acp {
            v["jsonrpc"] = json!("2.0");
        }
        let mut data = v.to_string().into_bytes();
        data.push(b'\n');
        self.input.write_all(&data).await.map_err(|e| e.to_string())
    }
    pub async fn read(&mut self) -> Result<Value, String> {
        loop {
            let line = self
                .lines
                .next_line()
                .await
                .map_err(|e| e.to_string())?
                .ok_or("CLI disconnected. Check its login and version in Settings.")?;
            if line.trim().is_empty() {
                continue;
            }
            return serde_json::from_str(&line).map_err(|_| "Invalid JSON from agent CLI".into());
        }
    }
    pub async fn rpc(&mut self, id: u64, method: &str, params: Value) -> Result<Value, String> {
        self.send(json!({"id":id,"method":method,"params":params}))
            .await?;
        loop {
            let v = self.read().await?;
            if v["method"].is_string() && !v["id"].is_null() {
                self.unsupported(&v).await?;
            } else if v["id"] == id {
                return v.get("result").cloned().ok_or_else(|| {
                    v["error"]["message"]
                        .as_str()
                        .unwrap_or("CLI request failed")
                        .to_owned()
                });
            }
        }
    }
    pub async fn unsupported(&mut self, v: &Value) -> Result<(), String> {
        self.send(
            json!({"id":v["id"],"error":{"code":-32601,"message":"Unsupported host request"}}),
        )
        .await
    }
    pub async fn initialize(&mut self, agent: AgentBackend) -> Result<Value, String> {
        if self.acp {
            self.rpc(
                1,
                "initialize",
                json!({
                    "protocolVersion":1, "clientCapabilities":{},
                    "clientInfo":{"name":"jd-harness","version":CORE_VERSION}
                }),
            )
            .await
        } else if agent == AgentBackend::Codex {
            let init = self
                .rpc(
                    1,
                    "initialize",
                    json!({"clientInfo":{"name":"jd_harness","version":CORE_VERSION}}),
                )
                .await?;
            self.send(json!({"method":"initialized"})).await?;
            Ok(init)
        } else {
            self.send(json!({"type":"control_request","request_id":"init","request":{"subtype":"initialize"}})).await?;
            loop {
                let msg = self.read().await?;
                if msg["response"]["request_id"] == "init" {
                    return msg
                        .pointer("/response/response")
                        .cloned()
                        .ok_or_else(|| "Claude Code initialization failed".into());
                }
            }
        }
    }
}
