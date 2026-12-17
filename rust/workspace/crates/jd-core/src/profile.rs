//! Import the old Node profile once. Never merge independent histories.
use crate::engine::{CoreConfig, CoreEngine};
use serde_json::Value;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn legacy_dir(dir: &Path) -> PathBuf {
    if let Some(home) = env::var_os("HOME").map(PathBuf::from)
        && dir == home.join(".jd-harness")
        && env::var("JD_HOME").is_err()
    {
        return home.join(if cfg!(target_os = "macos") {
            "Library/Application Support/jd-harness"
        } else {
            ".local/share/jd-harness"
        });
    }
    dir.to_owned()
}

// Stage beside the destination so a crash cannot leave a partially imported
// profile. A concurrent startup can win publication without being overwritten.
fn publish(path: &Path, write: impl FnOnce(&Path) -> Result<(), String>) -> Result<(), String> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let result = write(&tmp).and_then(|()| match fs::hard_link(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.to_string()),
    });
    let _ = fs::remove_file(tmp);
    result
}

pub fn prepare(dir: &Path) -> Result<CoreConfig, String> {
    let old = legacy_dir(dir);
    let db = dir.join("jd-harness.db");
    let legacy_db = old.join("db.sqlite");
    let config = dir.join("config.json");
    let legacy_config = old.join("config.json");
    if !db.try_exists().map_err(|e| e.to_string())? {
        if !config.try_exists().map_err(|e| e.to_string())? && legacy_config.is_file() {
            publish(&config, |tmp| {
                fs::copy(&legacy_config, tmp)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            })?;
        }
        if legacy_db.try_exists().map_err(|e| e.to_string())? {
            publish(&db, |tmp| {
                jd_storage::db::snapshot_legacy(&legacy_db, tmp)
                    .map_err(|e| format!("Unable to import {}: {e}", legacy_db.display()))
            })?;
        }
    }
    let bytes = match fs::read(&config) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(CoreConfig::default()),
        Err(e) => return Err(e.to_string()),
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        eprintln!("Malformed config.json, using defaults and preserving the file");
        return Ok(CoreConfig::default());
    };
    let mut cfg = CoreConfig::default();
    let (provider, model, _, _) =
        CoreEngine::provider_meta(value["provider"].as_str().unwrap_or_default());
    cfg.provider = provider.into();
    cfg.model = value["model"].as_str().unwrap_or(model).into();
    cfg.permission_mode =
        serde_json::from_value(value["permissionMode"].clone()).unwrap_or_default();
    cfg.agent_backend = serde_json::from_value(value["agentBackend"].clone()).unwrap_or_default();
    cfg.opencode_model = value["opencodeModel"].as_str().unwrap_or_default().into();
    if let Some(servers) = value["mcpServers"].as_object() {
        for (name, entry) in servers {
            match serde_json::from_value(entry.clone()) {
                Ok(server) => {
                    cfg.mcp_servers.insert(name.clone(), server);
                }
                Err(_) => eprintln!("Ignoring invalid MCP server {name}"),
            }
        }
    }
    Ok(cfg)
}

// Keep unrelated settings from older/newer clients when changing one preference.
pub fn save(dir: &Path, before: &CoreConfig, after: &CoreConfig) -> io::Result<()> {
    use std::io::Write;
    let path = dir.join("config.json");
    let mut document: Value = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e),
    };
    let fields = document
        .as_object_mut()
        .ok_or_else(|| io::Error::other("Expected a JSON object in config.json"))?;
    let previous = serde_json::to_value(before)?;
    if let Value::Object(next) = serde_json::to_value(after)? {
        for (key, value) in next {
            if previous[&key] != value || !fields.contains_key(&key) {
                fields.insert(key, value);
            }
        }
    }
    let tmp = dir.join(format!(".{}.tmp", Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    let write = || -> io::Result<()> {
        serde_json::to_writer_pretty(&mut file, &document)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &path)
    };
    let result = write();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
