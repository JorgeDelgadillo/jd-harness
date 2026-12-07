# Migration Handoff — jd-harness (Full-App Experiment Complete)

- **Branch:** `experiment/rust-migration` (local commits only; not pushed)
- **Status:** All blocks implemented and verified.
- **What was built & verified:**
  1. **11 `rust-anything` unit crates with `Gate passed.`** (`permissions-rs`, `util-rs`, `git-rs`, `skills-rs`, `filepath-rs`, `events-rs`, `context-rs`, `continuity-rs`, `btw-rs`, `btwcommand-rs`, `providers-rs`) — **7,354 recorded cases + 1,846 held-out fuzz inputs = 9,200 behavioral checks passing 100%**.
  2. **8-crate pure-Rust backend + demo + tooling workspace (`rust/workspace/`):**
     - `jd-contracts`, `jd-storage` (bundled `rusqlite`, all 11 SQLite migrations), `jd-providers` (`reqwest` + `eventsource-stream`), `jd-mcp` (stdio + Streamable HTTP), `jd-opencode` (HTTP/SSE, dynamic-import blocker removed), `jd-core` (engine + tools + embeddable library + standalone JSON-Lines stdio binary), `jd-mcp-demo` (stdio + `--http`), `jd-xtask` (`version-check`, `smoke-core`).
     - Verified with `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `jd-xtask version-check`, `jd-xtask smoke-core`, and the original `scripts/smoke-core-stdio.mjs` passing against the Rust `jd-core` binary.
  3. **Pure-Rust Leptos 0.7 WASM Desktop UI (`rust/desktop-ui/`):**
     - Uses `jd-contracts`, `pulldown-cmark`, `syntect` (`default-fancy`), Tauri 2 IPC (`wasm-bindgen`), `Trunk.toml`, and `index.html` reusing `apps/desktop/src/styles.css`.
     - Verified against `wasm32-unknown-unknown` + native unit tests.
  4. **Original TypeScript app untouched:** `pnpm test` passes 36/36 test files (183 tests).
- **Key files:** [MAP.md](MAP.md), [PORT_MAP.md](PORT_MAP.md), [DECISIONS.md](DECISIONS.md), [GLOSSARY.md](GLOSSARY.md).
