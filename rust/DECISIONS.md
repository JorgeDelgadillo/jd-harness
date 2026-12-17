# Architecture Decision Records — jd-harness Rust Migration

Source of truth for the full-app migration of `jd-harness` from TypeScript/Node/React to pure Rust using `rust-anything`.

## ADR-001: Full-application migration scope

Status: accepted (2026-12-07)
Context: `jd-harness` currently consists of a Tauri 2 Rust shell (`apps/desktop/src-tauri`), a React 19 WebView frontend (`apps/desktop/src`), a Node.js/TypeScript backend (`packages/*`), a demo MCP server (`servers/demo`), and Node build/release scripts (`scripts/`). The owner wants to evaluate and execute a complete migration to Rust with functional parity.
Decision: Migrate the entire application to Rust, including all backend packages (`packages/contracts`, `packages/storage`, `packages/providers`, `packages/mcp`, `packages/opencode`, `packages/core`), the desktop frontend (`apps/desktop/src`), the reference MCP server (`servers/demo`), and workspace automation scripts (`scripts/`). Keep the original TypeScript implementation in place as reference until final cutover.
Consequences: Eliminates the Node.js runtime dependency in production and unifies the entire codebase in Rust. Requires primary-source crate research for UI, MCP, SQLite, and provider HTTP/SSE dependencies before porting dependent units.

## ADR-002: Desktop UI framework — Tauri 2 + Leptos (WASM)

Status: accepted (2026-12-07)
Context: `apps/desktop/src-tauri` is already a Tauri 2 Rust shell with OS keychain integration (`keyring 3`) and native macOS/Linux bundling (`.dmg`, `.AppImage`, `.deb`). Rewriting the UI in a non-WebView GPU framework (e.g., GPUI, Iced) would require rewriting all CSS layouts, Markdown rendering, syntax highlighting, and diffs from scratch.
Decision: Retain the Tauri 2 Rust shell and replace the React 19 frontend (`apps/desktop/src`) with a pure-Rust Leptos (WASM) frontend, using `pulldown-cmark` + `syntect` (or verified equivalents from `rust/research/`) to replace `react-markdown`, `remark-gfm`, and `highlight.js`.
Consequences: Preserves existing CSS/HTML visual parity, Tauri IPC surface, OS keychain integration, and desktop packaging while making 100% of frontend logic Rust. Requires `wasm32-unknown-unknown` target and `trunk` / `wasm-bindgen` for UI builds.

## ADR-003: Backend shape — JSON-Lines stdio during migration, embeddable crate + binary after lift

Status: accepted (2026-12-07)
Context: Currently `apps/desktop/src-tauri` communicates with `packages/core/src/main.ts` over JSON-Lines on stdio (`D-012`), which is also exercised by `scripts/smoke-core-stdio.mjs`.
Decision: Keep the JSON-Lines stdio protocol as the behavioral boundary during migration so `rust-anything app record` and `app replay` verify 1:1 parity against the TypeScript core. After `app lift`, expose `jd-core` both as an embeddable Rust library crate (for direct Tauri integration) and as a standalone CLI/stdio binary.
Consequences: Enables black-box behavioral replay at every wave without breaking Tauri IPC, and enables eliminating the sidecar process once parity is proven.

## ADR-004: Backward compatibility with on-disk state and wire formats

Status: accepted (2026-12-07)
Context: Existing `jd-harness` installations store sessions, messages, projects, and permission rules in SQLite (`jd-harness.db`), user settings in `config.json`, and secrets in the OS keychain (`keyring 3`).
Decision: Maintain 100% backward compatibility with the existing SQLite schema, `config.json` format, OS keychain entries, and JSON-Lines protocol messages. Equivalence bar: exact JSON structure and error semantics, normalizing only nondeterministic fields (timestamps, UUIDs, ephemeral ports) in recorded cases.
Consequences: Existing user data works seamlessly across TypeScript and Rust builds. SQLite migrations and JSON serialization must match existing column names, nullability, and camelCase wire keys.

## ADR-005: Core Rust crate stack (subject to primary-source verification)

Status: accepted (2026-12-07)
Context: `rust-anything analyze --whole-app` flagged external npm dependencies across backend, UI, and demo server with `unknown` or `partial` Rust crate mappings.
Decision: Adopt the following target Rust ecosystem stack, verifying each against primary sources in `rust/research/<topic>.md` before porting dependent units:

- Async runtime: `tokio`
- HTTP & SSE (Anthropic, OpenAI, OpenRouter, Gemini, OpenCode): `reqwest` + `eventsource-stream`
- SQLite (`better-sqlite3`): `rusqlite` (with `bundled` feature)
- MCP client & demo server (`@modelcontextprotocol/*`, `zod`): `rmcp` + `serde` / `schemars`
- Markdown & syntax highlighting (`react-markdown`, `remark-gfm`, `highlight.js`): `pulldown-cmark` + `syntect`
- Workspace scripts (`scripts/`): Rust `xtask` binary (`cargo xtask ...`)
  Consequences: Avoids unmaintained wrapper crates (e.g., third-party Anthropic/OpenCode wrappers) by using `reqwest` + SSE directly, and aligns MCP with the official Rust SDK (`rmcp`).

## ADR-006: Target platforms, toolchain, and migration checkpoints

Status: accepted (2026-12-07)
Context: `jd-harness` targets macOS and Linux desktops (`D-002`, `D-031`). Current local toolchain is Rust `1.100.0` (stable).
Decision: Target Linux (`x86_64`) and macOS (`aarch64` and `x86_64`) on Rust stable (edition 2021/2024). Pause for owner review and go-ahead at the end of each migration wave, reporting gate results, diff/replay counts, fallback rate, and `obligations --check` blockers.
Consequences: Keeps risk bounded per wave and ensures every architectural trade-off is reviewed before advancing.

## ADR-007: Wave 3 tangled core ported as one unit

Status: accepted (2026-12-07)
Context: `packages/core/src/dispatch.ts`, `packages/core/src/engine.ts`, and `packages/core/src/native-runner.ts` (2,212 lines total) import each other circularly.
Decision: Port `dispatch.ts`, `engine.ts`, and `native-runner.ts` together as a single Wave 3 unit rather than introducing temporary bridge glue between them.
Consequences: Cleaner Rust ownership and async task architecture inside the core loop with no cross-bridge callback overhead.

## ADR-008: Install `rust-anything` skill in `.agents/skills/rust-anything/`

Status: accepted (2026-12-07)
Context: Per `D-032`, agent skills live in `.agents/skills/`.
Decision: Keep the `rust-anything` skill (`SKILL.md`, `whole-app.md`, `new-app.md`, `languages/typescript.md`) installed under `.agents/skills/rust-anything/` on the migration branch so any agent session follows the same verified workflow.
Consequences: Self-contained migration workflow reproducible across sessions.
