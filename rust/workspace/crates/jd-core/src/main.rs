//! Standalone JSON-Lines stdio binary for jd-core.

#![forbid(unsafe_code)]

use std::path::PathBuf;

#[tokio::main]
async fn main() {
    let home = std::env::var("JD_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("HOME")
                .map(|h| PathBuf::from(h).join(".jd-harness"))
                .unwrap_or_else(|_| PathBuf::from(".jd-harness"))
        });
    let workdir = std::env::var("JD_WORKDIR").unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| ".".to_owned())
    });

    if let Err(err) = jd_core::run_stdio_server(home, workdir).await {
        eprintln!("jd-core fatal error: {err}");
        std::process::exit(1);
    }
}
