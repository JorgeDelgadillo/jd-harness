# Migration Handoff — jd-harness (Pure-Rust Core Embedded & PR-Ready)

- **Branch:** `experiment/rust-migration` (pushed to `origin`, GitHub Actions CI green)
- **Status:** Full backend Rust migration complete (P0 runtime parity + P1 embedded Tauri integration & Node-free packaging + P2 CI, version lockstep, and scaffold cleanup).
- **What was built & verified:**
  1. **11 `rust-anything` behavioral gates passed prior to consolidation:** 7,354 recorded cases + 1,846 held-out fuzz inputs = 9,200 behavioral checks passing 100% (temporary `rust/*-rs` recording scaffolds removed once consolidated into `rust/workspace/`).
  2. **8-crate pure-Rust backend + demo + tooling workspace (`rust/workspace/`):**
     - `jd-contracts`, `jd-storage` (bundled `rusqlite`, all 11 SQLite migrations), `jd-providers` (`reqwest` + `eventsource-stream` for Anthropic, OpenRouter, OpenAI, Google Gemini with tool calling & live model listing, Ollama, Fake), `jd-mcp` (stdio + Streamable HTTP + per-session tool merging), `jd-opencode` (v2 HTTP + `/api/event` SSE streaming, model switching, interrupts, account/login RPCs), `jd-core` (61/61 RPC parity: permissions gating, skills, artifacts, BTW, branching, embeddable `&self` engine + standalone JSON Lines stdio binary), `jd-mcp-demo` (stdio + `--http`), `jd-xtask` (`version-check`, `smoke-core`).
  3. **Embedded in Tauri 2 (`apps/desktop/src-tauri/`):**
     - `jd-core` runs in-process by default with direct `keyring` `SecretLookup`, concurrent RPC dispatch, and graceful `shutdown()` on exit.
     - Packaged installers (`.AppImage`, `.deb`, `.dmg`) require **zero bundled Node.js runtime or `better-sqlite3` prebuilds**. `JD_USE_NODE_CORE=1` remains available as an optional dev fallback.
  4. **Pure-Rust Leptos 0.7 WASM Desktop UI prototype (`rust/desktop-ui/`):**
     - Uses `jd-contracts`, `pulldown-cmark`, `syntect` (`default-fancy`), Tauri 2 IPC (`wasm-bindgen`), `Trunk.toml`, and `index.html` reusing `apps/desktop/src/styles.css`.
  5. **CI & Verification:**
     - GitHub Actions (`check` + `rust` jobs) green across Prettier, version lockstep, TypeScript tests, `rust/workspace` (`fmt`, `clippy -D warnings`, `test`, `smoke-core`), `apps/desktop/src-tauri` (`fmt`, `clippy -D warnings`, `test`), and `rust/desktop-ui` (`fmt`, `test`).
- **Key files:** [MAP.md](MAP.md), [PORT_MAP.md](PORT_MAP.md), [DECISIONS.md](DECISIONS.md), [GLOSSARY.md](GLOSSARY.md).
