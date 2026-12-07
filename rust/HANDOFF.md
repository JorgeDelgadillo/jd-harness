# Migration Handoff — jd-harness

- **Branch:** `experiment/rust-migration`
- **Current wave:** Wave 0 (4 of 16 Wave 0 units ported and gated: `permissions-rs`, `util-rs`, `git-rs`, `skills-rs`)
- **Cumulative proof:** 2,237 recorded cases + 662 held-out fuzz inputs passing 100% across 4 gated crates.
- **Next units (Wave 0):**
  - `packages/core/src/provider-registry.ts`, `packages/core/src/types.ts`, `packages/core/src/runner.ts`
  - `packages/contracts/src/index.ts`, `packages/storage/src/db.ts`, `packages/mcp/src/oauth.ts`, `packages/opencode/src/types.ts`, `packages/providers/src/types.ts`
  - `apps/desktop/src/filePath.ts`, `apps/desktop/src/providers.ts` (require `wasm32-unknown-unknown` + `wasm-bindgen-cli`)
  - `servers/demo/src/index.ts`, `scripts/`
- **Skill to load next:** `.agents/skills/rust-anything/whole-app.md` and `.agents/skills/rust-anything/SKILL.md`
- **Key files:**
  - Plan & claims: [MAP.md](MAP.md)
  - Measured state: [PORT_MAP.md](PORT_MAP.md)
  - Decisions: [DECISIONS.md](DECISIONS.md) (ADR-001 through ADR-008)
  - Glossary: [GLOSSARY.md](GLOSSARY.md)
  - Crate research: [rusqlite.md](research/rusqlite.md), [rmcp.md](research/rmcp.md), [reqwest-sse.md](research/reqwest-sse.md), [leptos-tauri.md](research/leptos-tauri.md)
- **Notes / Friction observed:**
  - `rust-anything 5.2.0` class wrappers in `index.cjs` omit `jsError(e)` (fixed in `rust/permissions-rs/index.cjs`).
  - Side-effecting / nondeterministic exports (`newId`, `openExternalUrl`, `runGit`) are kept via `--keep` during unit scaffolding and will be implemented natively in Rust inside `rust/app` (using `uuid`, `open`, `tokio::process::Command`).
