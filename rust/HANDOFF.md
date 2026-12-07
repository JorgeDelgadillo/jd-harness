# Migration Handoff — jd-harness

- **Branch:** `experiment/rust-migration`
- **Completed crates (7 total, all `Gate passed.`):**
  - Wave 0: `permissions-rs`, `util-rs`, `git-rs`, `skills-rs`, `filepath-rs`
  - Wave 1: `context-rs` (#1 priority), `events-rs` (#4 priority)
- **Cumulative proof:** 4,557 recorded cases + 1,135 held-out fuzz inputs = **5,692 behavioral checks passing 100%**.
- **Recommended next milestone:**
  - Port remaining pure logic units (`packages/core/src/paths.ts`, `packages/core/src/continuity.ts`, `packages/core/src/btw.ts`, `apps/desktop/src/btwCommand.ts`, `apps/desktop/src/state.ts`), OR
  - Stand up the Cargo workspace (`rust/Cargo.toml`) with `jd-contracts` + `jd-storage` (`rusqlite` bundled, 11 SQLite migrations) + `rust/app` front door for `app record` / `app replay` against the JSON-Lines stdio core.
- **Skill to load next:** `.agents/skills/rust-anything/whole-app.md` and `.agents/skills/rust-anything/SKILL.md`
- **Key files:**
  - Plan & claims: [MAP.md](MAP.md)
  - Measured state: [PORT_MAP.md](PORT_MAP.md)
  - Decisions: [DECISIONS.md](DECISIONS.md) (ADR-001 through ADR-008)
  - Glossary: [GLOSSARY.md](GLOSSARY.md)
  - Crate research: [rusqlite.md](research/rusqlite.md), [rmcp.md](research/rmcp.md), [reqwest-sse.md](research/reqwest-sse.md), [leptos-tauri.md](research/leptos-tauri.md)
