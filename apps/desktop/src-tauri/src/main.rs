// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! jd-harness desktop shell.
//!
//! Owns three responsibilities:
//! 1. Hosting the embedded Rust `jd-core` engine (with optional legacy Node sidecar fallback).
//! 2. The OS keychain bridge — the only reader/writer of secrets.
//! 3. The window. No business logic lives here.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use jd_contracts::{CoreEvent, CORE_VERSION};
use jd_core::engine::{CoreEngine, SecretLookup};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static CHILDREN: Mutex<Vec<Child>> = Mutex::new(Vec::new());

const SERVICE: &str = "jd-harness";
/// Points at a custom Node core entry; enables the legacy Node sidecar fallback.
const CORE_ENTRY_ENV: &str = "JD_CORE_ENTRY";
/// When set to "1", fall back to spawning the legacy Node sidecar instead of the embedded Rust core.
const USE_NODE_CORE_ENV: &str = "JD_USE_NODE_CORE";
/// Conventional dev location relative to the repo root.
const CORE_ENTRY_DEFAULT: &str = "../../../packages/core/dist/main.js";

#[derive(Default)]
struct CoreState {
    embedded: Mutex<Option<Arc<CoreEngine>>>,
    stdin: Mutex<Option<std::process::ChildStdin>>,
    pending: Mutex<HashMap<String, mpsc::Sender<Value>>>,
}

fn core_entry(app: &AppHandle) -> String {
    if let Ok(custom) = std::env::var(CORE_ENTRY_ENV) {
        return custom;
    }
    // In dev, always use the freshly compiled workspace entry. A previous
    // package run can leave a stale copy under target/<profile>/core, and
    // preferring it silently runs old core code.
    if cfg!(dev) {
        let from_crate = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../packages/core/dist/main.js");
        if from_crate.exists() {
            return from_crate.to_string_lossy().into_owned();
        }
    }
    // Packaged layout: the core tree ships as a Tauri resource.
    if let Ok(resource_dir) = app.path().resource_dir() {
        let packaged = resource_dir.join("core").join("dist").join("main.js");
        if packaged.exists() {
            return packaged.to_string_lossy().into_owned();
        }
    }
    // Fallbacks for unusual working directories.
    let from_crate = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/core/dist/main.js");
    if from_crate.exists() {
        return from_crate.to_string_lossy().into_owned();
    }
    for candidate in [
        "../../../packages/core/dist/main.js",
        "../packages/core/dist/main.js",
        "packages/core/dist/main.js",
    ] {
        if std::path::Path::new(candidate).exists() {
            return candidate.to_string();
        }
    }
    CORE_ENTRY_DEFAULT.to_string()
}

/// Prefer the Node runtime bundled alongside the packaged core (same ABI as
/// the packaged better-sqlite3 prebuild). Fall back to host Node in dev or
/// when running against a custom `JD_CORE_ENTRY`.
fn node_binary(app: &AppHandle, entry: &str) -> String {
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    let custom_entry = std::env::var(CORE_ENTRY_ENV).is_ok();
    if !cfg!(dev) {
        if let Some(core_dir) = std::path::Path::new(entry)
            .parent()
            .and_then(|p| p.parent())
        {
            let sibling = core_dir.join("bin").join(bin_name);
            if sibling.exists() {
                return sibling.to_string_lossy().into_owned();
            }
        }
        if !custom_entry {
            if let Ok(resource_dir) = app.path().resource_dir() {
                let packaged = resource_dir.join("core").join("bin").join(bin_name);
                if packaged.exists() {
                    return packaged.to_string_lossy().into_owned();
                }
            }
        }
    }
    for candidate in [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ] {
        if std::path::Path::new(candidate).exists() {
            return candidate.to_string();
        }
    }
    "node".to_string()
}

/// Default session workdir. In development the shell runs from
/// `apps/desktop/src-tauri`, so using its own cwd would make sessions
/// default to that directory. Prefer the repo root; packaged builds use
/// the user's home. `JD_WORKDIR` overrides both.
fn default_workdir(app: &AppHandle) -> PathBuf {
    if let Ok(custom) = std::env::var("JD_WORKDIR") {
        let path = PathBuf::from(custom);
        if path.is_dir() {
            return path;
        }
        eprintln!(
            "[shell] ignoring JD_WORKDIR (not a directory): {}",
            path.display()
        );
    }

    let dev_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    if dev_root.join("pnpm-workspace.yaml").exists() {
        if let Ok(canonical) = dev_root.canonicalize() {
            return canonical;
        }
    }

    if let Ok(home) = app.path().home_dir() {
        return home;
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Strip AppImage-injected library paths before spawning host binaries
/// (such as `/usr/bin/node` or `xdg-open`) so they link against the host's
/// system libraries instead of the older libraries bundled inside the AppImage.
fn strip_appdir_entries(value: &str, appdir: &str, sep: char) -> Option<String> {
    let prefix = appdir.trim_end_matches('/');
    if prefix.is_empty() {
        return Some(value.to_string());
    }
    let kept: Vec<&str> = value
        .split(sep)
        .filter(|entry| {
            let trimmed = entry.trim();
            !trimmed.is_empty() && trimmed != prefix && !trimmed.starts_with(&format!("{prefix}/"))
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(&sep.to_string()))
    }
}

/// `LD_PRELOAD` accepts both ASCII whitespace and `:` as separators (`ld.so(8)`).
fn strip_appdir_preload(value: &str, appdir: &str) -> Option<String> {
    let prefix = appdir.trim_end_matches('/');
    if prefix.is_empty() {
        return Some(value.to_string());
    }
    let kept: Vec<&str> = value
        .split(|c: char| c.is_ascii_whitespace() || c == ':')
        .filter(|entry| {
            !entry.is_empty() && *entry != prefix && !entry.starts_with(&format!("{prefix}/"))
        })
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(" "))
    }
}

fn sanitize_host_command(command: &mut Command) {
    let Ok(appdir) = std::env::var("APPDIR") else {
        return;
    };
    if appdir.trim().is_empty() {
        return;
    }

    if let Ok(ld_library_path) = std::env::var("LD_LIBRARY_PATH") {
        match strip_appdir_entries(&ld_library_path, &appdir, ':') {
            Some(cleaned) => {
                command.env("LD_LIBRARY_PATH", cleaned);
            }
            None => {
                command.env_remove("LD_LIBRARY_PATH");
            }
        }
    }

    if let Ok(ld_preload) = std::env::var("LD_PRELOAD") {
        match strip_appdir_preload(&ld_preload, &appdir) {
            Some(cleaned) => {
                command.env("LD_PRELOAD", cleaned);
            }
            None => {
                command.env_remove("LD_PRELOAD");
            }
        }
    }
}

fn use_node_sidecar() -> bool {
    std::env::var(USE_NODE_CORE_ENV).as_deref() == Ok("1") || std::env::var(CORE_ENTRY_ENV).is_ok()
}

fn core_home_dir(app: &AppHandle) -> PathBuf {
    if let Ok(custom) = std::env::var("JD_HOME") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(home) = app.path().home_dir() {
        return home.join(".jd-harness");
    }
    std::env::var("HOME")
        .map(|h| PathBuf::from(h).join(".jd-harness"))
        .unwrap_or_else(|_| PathBuf::from(".jd-harness"))
}

fn start_embedded_core(app: &AppHandle, state: &Arc<CoreState>) -> Result<(), String> {
    let home = core_home_dir(app);
    let workdir = default_workdir(app);
    let workdir_str = workdir.to_string_lossy().into_owned();
    eprintln!(
        "[shell] starting embedded Rust core (home: {}, workdir: {})",
        home.display(),
        workdir.display()
    );

    let (event_tx, mut event_rx) = tokio::sync::mpsc::unbounded_channel::<CoreEvent>();
    let app_for_secrets = app.clone();
    let secret_lookup: SecretLookup = Arc::new(move |key: &str| {
        match keyring::Entry::new(SERVICE, key).and_then(|entry| entry.get_password()) {
            Ok(secret) => Some(secret),
            Err(keyring::Error::NoEntry) => None,
            Err(err) => {
                let text = format!("keychain read failed for '{key}': {err}");
                eprintln!("[shell] {text}");
                let _ = app_for_secrets.emit(
                    "core-event",
                    json!({
                        "kind": "event",
                        "event": "log",
                        "params": { "level": "error", "message": text }
                    }),
                );
                None
            }
        }
    });

    let engine = Arc::new(
        CoreEngine::open(home, workdir_str, event_tx)?.with_keychain(
            secret_lookup,
            Arc::new(|key, value| match value {
                Some(secret) => set_secret(key.to_owned(), secret.to_owned()),
                None => delete_secret(key.to_owned()),
            }),
        ),
    );
    *state.embedded.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&engine));

    let app_for_events = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = event_rx.recv().await {
            let _ = app_for_events.emit("core-event", &ev);
        }
    });

    let engine_for_mcp = Arc::clone(&engine);
    tauri::async_runtime::spawn(async move {
        engine_for_mcp.start_configured_mcp_servers().await;
    });

    eprintln!("[core] ready (embedded Rust v{CORE_VERSION})");
    let _ = app.emit(
        "core-event",
        CoreEvent::new("core.ready", json!({ "version": CORE_VERSION })),
    );
    Ok(())
}

fn spawn_core(app: &AppHandle, state: &Arc<CoreState>) -> Result<(), String> {
    if !use_node_sidecar() {
        return start_embedded_core(app, state);
    }

    let workdir = default_workdir(app);
    let entry = core_entry(app);
    if !std::path::Path::new(&entry).exists() {
        return Err(format!(
            "core entry not found: {entry}. Run `pnpm build:packages` first, or set {CORE_ENTRY_ENV}."
        ));
    }
    let node = node_binary(app, &entry);
    eprintln!(
        "[shell] starting core: {entry} (node: {node}, workdir: {})",
        workdir.display()
    );
    let mut command = Command::new(&node);
    command.arg(&entry);
    command
        .current_dir(&workdir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    sanitize_host_command(&mut command);
    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to spawn core process: {e}"))?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "core has no stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "core has no stdout".to_string())?;
    *state.stdin.lock().unwrap_or_else(|e| e.into_inner()) = Some(stdin);

    let app = app.clone();
    let state = state.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match message.get("kind").and_then(Value::as_str) {
                Some("event") => {
                    let _ = app.emit("core-event", message);
                }
                Some("response") => route_response(&state, &message),
                Some("request") => handle_core_request(&app, &state, &message),
                _ => {}
            }
        }
        // The reader ending means the core died; tell the UI.
        let _ = app.emit(
            "core-event",
            json!({"kind": "event", "event": "core.died", "params": {"exitCode": null}}),
        );
    });

    CHILDREN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(child);
    Ok(())
}

fn route_response(state: &Arc<CoreState>, message: &Value) {
    let Some(id) = message.get("id").and_then(Value::as_str) else {
        return;
    };
    let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(sender) = pending.remove(id) {
        let _ = sender.send(message.clone());
    }
}

/// Requests from the core that the shell itself serves (keychain bridge).
/// Keychain failures are logged loudly: silent nulls make the UI look
/// like the key was never saved.
fn handle_core_request(app: &AppHandle, state: &Arc<CoreState>, message: &Value) {
    let Some(id) = message.get("id").and_then(Value::as_str) else {
        return;
    };
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();

    let response = match method {
        "secrets.get" => {
            let key = message
                .pointer("/params/key")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let value =
                match keyring::Entry::new(SERVICE, key).and_then(|entry| entry.get_password()) {
                    Ok(secret) => Some(secret),
                    Err(keyring::Error::NoEntry) => None,
                    Err(err) => {
                        let text = format!("keychain read failed for '{key}': {err}");
                        eprintln!("[shell] {text}");
                        let _ = app.emit(
                            "core-event",
                            json!({
                                "kind": "event",
                                "event": "log",
                                "params": { "level": "error", "message": text }
                            }),
                        );
                        None
                    }
                };
            json!({"kind": "response", "id": id, "result": value})
        }
        "secrets.set" => {
            let key = message
                .pointer("/params/key")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let value = message
                .pointer("/params/value")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match keyring::Entry::new(SERVICE, key).and_then(|entry| entry.set_password(value)) {
                Ok(()) => json!({"kind": "response", "id": id, "result": null}),
                Err(err) => {
                    let text = format!("keychain write failed for '{key}': {err}");
                    eprintln!("[shell] {text}");
                    json!({
                        "kind": "response",
                        "id": id,
                        "error": { "code": "keychain_error", "message": text }
                    })
                }
            }
        }
        "secrets.delete" => {
            let key = message
                .pointer("/params/key")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let result = match keyring::Entry::new(SERVICE, key) {
                Ok(entry) => match entry.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                    Err(err) => Err(err.to_string()),
                },
                Err(err) => Err(err.to_string()),
            };
            match result {
                Ok(()) => json!({"kind": "response", "id": id, "result": null}),
                Err(err) => {
                    let text = format!("keychain delete failed for '{key}': {err}");
                    eprintln!("[shell] {text}");
                    json!({
                        "kind": "response",
                        "id": id,
                        "error": { "code": "keychain_error", "message": text }
                    })
                }
            }
        }
        _ => json!({
            "kind": "response",
            "id": id,
            "error": {
                "code": "unknown_method",
                "message": format!("the shell cannot handle method {method}")
            }
        }),
    };
    write_line(state, &response);
}

fn write_line(state: &Arc<CoreState>, message: &Value) {
    let mut guard = state.stdin.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(stdin) = guard.as_mut() {
        let _ = writeln!(stdin, "{message}");
        let _ = stdin.flush();
    }
}

/// Generic relay: the webview calls this for every core command.
/// Dispatches directly to the embedded Rust `CoreEngine` (or falls back to the
/// legacy Node sidecar when `JD_USE_NODE_CORE=1`). Never blocks the UI thread.
#[tauri::command]
async fn core_command(
    state: State<'_, Arc<CoreState>>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let embedded = state
        .embedded
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(engine) = embedded {
        let id = format!("c{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        let response = engine.dispatch(&id, &method, params).await;
        return if let Some(error) = response.error {
            Err(error.message)
        } else {
            Ok(response.result.unwrap_or(Value::Null))
        };
    }

    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let id = format!("c{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = mpsc::channel::<Value>();
        state
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), tx);

        write_line(
            &state,
            &json!({"kind": "request", "id": id, "method": method, "params": params}),
        );

        match rx.recv_timeout(Duration::from_secs(60)) {
            Ok(response) => {
                if let Some(error) = response.get("error") {
                    Err(error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("core error")
                        .to_string())
                } else {
                    Ok(response.get("result").cloned().unwrap_or(Value::Null))
                }
            }
            Err(_) => {
                state
                    .pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
                Err("timed out waiting for the core".into())
            }
        }
    })
    .await
    .map_err(|e| format!("core_command task failed: {e}"))?
}

#[tauri::command]
fn set_secret(key: String, value: String) -> Result<(), String> {
    keyring::Entry::new(SERVICE, &key)
        .map_err(|e| e.to_string())?
        .set_password(&value)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn secret_exists(key: String) -> Result<bool, String> {
    let entry = keyring::Entry::new(SERVICE, &key).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(_) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(err) => Err(format!("keychain read failed for '{key}': {err}")),
    }
}

#[tauri::command]
fn delete_secret(key: String) -> Result<(), String> {
    if let Ok(entry) = keyring::Entry::new(SERVICE, &key) {
        if entry.get_password().is_ok() {
            entry.delete_credential().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn validate_external_url(url: &str) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("only http(s) URLs can be opened".into());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid URL".into());
    }
    Ok(())
}

/// Open a validated http(s) URL in the user's browser. The webview never
/// navigates to remote origins; links are handed to the OS instead.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    validate_external_url(&url)?;

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(&url);
        command
    };
    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(&url);
        sanitize_host_command(&mut command);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("rundll32");
        command.args(["url.dll,FileProtocolHandler", &url]);
        command
    };
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err("opening external URLs is not supported on this platform".into());

    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("failed to open browser: {e}"))
}

#[tauri::command]
async fn restart_core(app: AppHandle, state: State<'_, Arc<CoreState>>) -> Result<(), String> {
    let prev = state
        .embedded
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(engine) = prev {
        engine.shutdown().await;
    }
    stop_children();
    *state.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
    spawn_core(&app, state.inner())
}

/// Ask cores to shut down so their OpenCode children can exit, then force
/// kill anything still around. `Child::kill` alone would SIGKILL the core
/// and leave the OpenCode server orphaned.
fn stop_children() {
    if let Ok(mut children) = CHILDREN.lock() {
        for mut child in children.drain(..) {
            #[cfg(unix)]
            {
                let pid = child.id().to_string();
                let _ = Command::new("kill").args(["-TERM", &pid]).status();
                std::thread::sleep(Duration::from_millis(150));
            }
            let _ = child.kill();
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(Arc::new(CoreState::default()))
        .setup(|app| {
            let handle = app.handle().clone();
            let state: State<'_, Arc<CoreState>> = app.state();
            spawn_core(&handle, state.inner())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            core_command,
            set_secret,
            secret_exists,
            delete_secret,
            open_external,
            restart_core
        ])
        .build(tauri::generate_context!())
        .expect("error while building jd-harness")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                let state: State<'_, Arc<CoreState>> = app.state();
                let prev = state
                    .embedded
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                if let Some(engine) = prev {
                    tauri::async_runtime::block_on(engine.shutdown());
                }
                stop_children();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{strip_appdir_entries, strip_appdir_preload, validate_external_url};

    #[test]
    fn accepts_http_and_https() {
        assert!(validate_external_url("https://example.com/a").is_ok());
        assert!(validate_external_url("http://localhost:1420").is_ok());
    }

    #[test]
    fn rejects_non_http_and_control_characters() {
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("https://example.com/\nevil").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn strips_appimage_library_paths_and_preserves_host_paths() {
        let appdir = "/tmp/.mount_jdharnoGBMoO";
        assert_eq!(
            strip_appdir_entries("/tmp/.mount_jdharnoGBMoO/usr/lib", appdir, ':'),
            None
        );
        assert_eq!(
            strip_appdir_entries(
                "/tmp/.mount_jdharnoGBMoO/usr/lib:/opt/custom/lib:/tmp/.mount_jdharnoGBMoO/lib",
                appdir,
                ':'
            ),
            Some("/opt/custom/lib".to_string())
        );
        assert_eq!(
            strip_appdir_preload("/opt/host.so:/tmp/.mount_jdharnoGBMoO/lib/x.so", appdir),
            Some("/opt/host.so".to_string())
        );
        assert_eq!(
            strip_appdir_preload("/tmp/.mount_jdharnoGBMoO/lib/x.so /opt/host.so", appdir),
            Some("/opt/host.so".to_string())
        );
    }
}
