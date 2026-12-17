# AGENTS.md

Working guide for AI coding agents operating in this repository. Read this
file before making any change.

## Project context

jd-harness is a personal AI harness with a desktop GUI (macOS/Linux): a
minimal, self-owned agent core plus MCP for external integrations. The
default runtime is the pure-Rust core workspace (`rust/workspace/`),
embedded directly inside the Tauri 2 desktop shell (`apps/desktop/src-tauri/`)
with bundled SQLite (`rusqlite`), native tools, providers, MCP host, and
OpenCode bridge. The original TypeScript packages (`packages/`) remain in
the repository as the reference implementation and optional legacy sidecar
(`JD_USE_NODE_CORE=1`). Development is active; treat the code and tests as
the source of truth.

## Language policy

All content is English: code, comments, identifiers, commit messages,
issues, pull requests, and documentation. No exceptions.

## Repository layout

- `README.md` — public overview and user setup
- `CONTRIBUTING.md` — process rules (branches, commits, PRs)
- `docs/DEVELOPMENT.md` — engineering standards
- `docs/design/` — architecture and integration design notes
  (`agent-backends.md` covers the OpenCode/Claude/Codex backend plan)
- `docs/plan/` — local-only plan (git-ignored, personal/company strategy;
  **may be absent in a clean checkout**)
- `apps/desktop/` — React UI and Tauri 2 shell (embeds `jd-core` in-process)
- `rust/workspace/` — pure-Rust core crates (`jd-contracts`, `jd-storage`,
  `jd-providers`, `jd-mcp`, `jd-opencode`, `jd-core`, `jd-mcp-demo`, `jd-xtask`)
- `rust/desktop-ui/` — experimental pure-Rust Leptos (WASM) desktop UI
- `packages/` — TypeScript contracts and reference implementation
  (core, providers, storage, MCP, OpenCode)
- `servers/` — reference MCP servers
- `.agents/skills/` — task-specific instructions (load with the skill
  tool or read directly)
- `.github/` — issue/PR templates and CI

## Before starting a task

1. If `docs/plan/04-roadmap.md` exists locally, check it for the current
   phase and acceptance criteria. Do not jump ahead of the active phase
   without being asked. The directory is intentionally untracked, so it
   is normal for it to be missing.
2. If `docs/plan/06-decisions.md` exists locally, check it for accepted
   decisions. Never contradict an accepted decision; if it needs
   revisiting, propose a new decision entry instead of silently
   deviating.
3. Load the matching skill from `.agents/skills/` before working on a
   subsystem (agent core, MCP, Tauri, releases). For external agent
   backends (OpenCode, Claude Code, Codex), read
   `docs/design/agent-backends.md` first.

## Hard rules

- **Never commit anything under `docs/plan/`.** It is git-ignored on
  purpose. If plan content must become public, rewrite it without
  personal/company specifics and move it under `docs/`.
- **Do not push unless the owner explicitly asks for it.** Commits are
  local by default; publishing to the remote is the owner's call.
- **No secrets in the repo.** API keys, tokens, and credentials never
  belong in code, config examples, or docs. The product stores secrets in
  the OS keychain — repo content must follow the same rule.
- **Keep application code in the existing structure**: `rust/workspace/`
  for Rust core crates, `packages/` for TypeScript contracts/reference
  libraries, `apps/desktop/` for UI/shell, `servers/` for reference MCP
  servers. Do not add a new top-level package without a design note.
- Keep changes small and reviewable: one logical change per commit,
  Conventional Commits format (see `CONTRIBUTING.md`).

## When a task touches the plan

If a local `docs/plan/` exists and implementation reality invalidates
something in it (a decision, a roadmap item, an estimate), update the
corresponding plan file in the same change and mention it in the commit
body. Plan docs are untracked, so those updates stay in the working tree
only. Never create `docs/plan/` just to satisfy a reference in another
document.
