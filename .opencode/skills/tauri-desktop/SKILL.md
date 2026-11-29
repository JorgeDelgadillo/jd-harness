---
name: Tauri Desktop
description: Work on the jd-harness Tauri 2 shell — IPC contracts, the Node sidecar for the agent core, platform quirks, and app security
---

# Tauri Desktop

jd-harness ships as a Tauri 2 app (Rust shell + web frontend). Decision
D-002: Tauri over Electron; decision D-003: the agent core runs as a
**Node sidecar**, not inside the Rust shell.

## Structure (once code exists)

```
apps/desktop/
├── src/            # frontend (React + Tailwind)
└── src-tauri/      # Rust shell: windowing, sidecar mgmt, keychain bridge
```

## Project and session state

Keep `activeProjectId` separate from `activeId`. The active project filters the sidebar chats; activating a chat also selects its owning project. Switching or creating a project clears the previous chat view before opening the selected project's chat or empty state. All GUI session creation paths pass `projectId`; never rely on the sidecar's launch directory.

## The sidecar contract

- The Rust shell **starts and can restart** the Node core process; it
  owns the lifecycle but never duplicates core logic. Automatic crash
  restart is a target, not implemented yet.
- The frontend talks to the core via the shell's IPC (typed commands +
  events). Keep one typed contract module shared by frontend and core
  (`packages/contracts`).
- Core events to surface: token deltas, tool-call state transitions
  (pending → approved → running → done), permission asks, MCP server
  status, session updates, usage updates.
- On core crash: the UI currently reports `core.died` and offers a
  manual restart. Automatic restart with a session-resume handshake is a
  target.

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
