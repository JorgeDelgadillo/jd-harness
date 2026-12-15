---
name: Tauri Desktop
description: Work on the jd-harness Tauri 2 shell — IPC contracts, the Node sidecar for the agent core, platform quirks, and app security
---

# Tauri Desktop

jd-harness ships as a Tauri 2 app (Rust shell + web frontend). Decision
D-002: Tauri over Electron. Decision D-033 (superseding D-003): the
pure-Rust `jd-core` engine runs **embedded in-process** inside the Tauri
shell by default — eliminating the Node runtime and sidecar pipes in
packaged installers — while retaining `JD_USE_NODE_CORE=1` as an optional
development fallback to the legacy TypeScript sidecar.

## Structure

```
apps/desktop/
├── src/            # frontend (React + Tailwind)
└── src-tauri/      # Rust shell: windowing, embedded jd-core host, keychain bridge
rust/workspace/
└── crates/jd-core/ # embeddable pure-Rust agent core crate
```

## Project and session state

Keep `activeProjectId` separate from `activeId`. The active project filters the sidebar chats; activating a chat also selects its owning project. Switching or creating a project clears the previous chat view before opening the selected project's chat or empty state. All GUI session creation paths pass `projectId`; never rely on the sidecar's launch directory.

## The core host contract

- The Rust shell hosts `jd_core::engine::CoreEngine` in-process via
  `Arc<CoreEngine>` with concurrent `&self` RPC dispatch on
  `tauri::async_runtime` and direct in-process `SecretLookup` backed by
  `keyring`. On `RunEvent::Exit` and `restart_core`, the shell calls
  `engine.shutdown().await` so child processes (OpenCode, stdio MCP) exit
  cleanly.
- The shell never duplicates agent business logic; `jd-core` remains
  transport-agnostic and also compiles as a standalone JSON Lines stdio
  binary (`cargo build --bin jd-core`).
- The frontend talks to the core via the shell's IPC (`core_command` +
  `core-event`). Keep wire contracts aligned across `packages/contracts`
  and `rust/workspace/crates/jd-contracts`.
- Core events to surface: token deltas, tool-call state transitions
  (pending → approved → running → done), permission asks, MCP server
  status, session updates, usage updates.
- Legacy fallback: setting `JD_USE_NODE_CORE=1` (or `JD_CORE_ENTRY`)
  spawns the Node sidecar over stdio and emits `core.died` if it exits.

## Security defaults

- Strict CSP in `tauri.conf.json`; no remote origins. External http(s)
  links are opened by the Rust `open_external` command, not in the
  webview.
- Capabilities: grant the frontend only the IPC commands it uses; never
  blanket-allow shell/command execution from the webview.
- The webview never handles provider API keys — keychain access stays
  behind shell commands.

## Platform notes

- **macOS**: WKWebView; package as a universal `.dmg`; sign and notarize
  with Developer ID when distributing (see the release skill).
- **Linux**: WebKitGTK; ship `.AppImage` (primary) and `.deb`.
- Webview behavior differs subtly between platforms (fonts, scrollbars,
  file dialogs) — verify on both before merging UI changes.

## Keychain bridge

macOS Keychain / libsecret (Linux) via the `keyring` crate, exposed as a
small IPC command set — `set_secret` / `get_secret` / `delete_secret` —
scoped to the app's service name. Nothing else reads or writes secrets.
