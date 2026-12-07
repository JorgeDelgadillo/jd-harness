# Migration Handoff — jd-harness

- **Branch:** `experiment/rust-migration`
- **Current wave:** Wave 0 (1 of 16 Wave 0 units ported and gated; PoC validated)
- **Next unit:** `packages/contracts/src/index.ts` or `packages/core/src/util.ts` / `packages/core/src/git.ts` (remaining Wave 0 leaf units)
- **Skill to load next:** `.agents/skills/rust-anything/whole-app.md` and `.agents/skills/rust-anything/SKILL.md`
- **Key files:**
  - Plan & claims: [MAP.md](MAP.md)
  - Measured state: [PORT_MAP.md](PORT_MAP.md)
  - Decisions: [DECISIONS.md](DECISIONS.md) (ADR-001 through ADR-008)
  - Glossary: [GLOSSARY.md](GLOSSARY.md)
  - Crate research: [rusqlite.md](research/rusqlite.md), [rmcp.md](research/rmcp.md), [reqwest-sse.md](research/reqwest-sse.md), [leptos-tauri.md](research/leptos-tauri.md)
- **Notes / Friction observed:**
  - `rust-anything 5.2.0` generated `index.cjs` without `try { ... } catch (e) { throw jsError(e) }` around class constructors/methods, causing `Err("TypeError: ...")` to surface as plain `Error` instead of `TypeError`. Fixed locally in `rust/permissions-rs/index.cjs` (keep in mind if `rust-anything refresh` regenerates `index.cjs` for class units).
  - Whole-app front door (`rust/app`) and `app record` have not been created yet; recommended next milestone is completing Wave 0 leaf units and setting up `app record` against the JSON-Lines stdio core (`packages/core/src/main.ts`).
