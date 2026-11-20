# AGENTS.md

Working guide for AI coding agents operating in this repository. Read this
file before making any change.

## Project context

jd-harness is a personal AI harness with a desktop GUI (macOS/Linux): a
minimal, self-owned agent core plus MCP for external integrations. The
repository is in **pre-development**: right now it holds only planning
documents, guidelines, and skills — no application code yet.

## Language policy

All content is English: code, comments, identifiers, commit messages,
issues, pull requests, and documentation. No exceptions.

## Repository layout

- `README.md` — public overview
- `CONTRIBUTING.md` — process rules (branches, commits, PRs)
- `docs/DEVELOPMENT.md` — engineering standards
- `docs/design/` — architecture and integration design notes
  (`agent-backends.md` covers the OpenCode/Claude/Codex backend plan)
- `docs/plan/` — local-only plan (git-ignored, personal/company strategy)
- `.opencode/skills/` — task-specific instructions (load with the skill
  tool)
- `.github/` — issue and PR templates

## Before starting a task

1. Check `docs/plan/04-roadmap.md` for the current phase and its
   acceptance criteria. Do not jump ahead of the active phase without
   being asked.
2. Check `docs/plan/06-decisions.md` for accepted decisions. Never
   contradict an accepted decision; if it needs revisiting, propose a new
   decision entry instead of silently deviating.
3. Load the matching skill from `.opencode/skills/` before working on a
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
- **Do not create application code yet** unless explicitly asked: Phase 1
  has not started. Changes before that are docs-, tooling-, or
  repo-hygiene only.
- Keep changes small and reviewable: one logical change per commit,
  Conventional Commits format (see `CONTRIBUTING.md`).

## When a task touches the plan

If implementation reality invalidates something in `docs/plan/` (a
decision, a roadmap item, an estimate), update the corresponding plan file
in the same change and mention it in the commit body. Plan docs are
untracked, so those updates stay in the working tree only.
