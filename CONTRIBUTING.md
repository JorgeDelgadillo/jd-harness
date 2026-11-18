# Contributing

Process rules for everyone — humans and AI agents alike. See also
`AGENTS.md` (agent-specific guidance) and `docs/DEVELOPMENT.md`
(engineering standards).

## Language

English only, everywhere: code, comments, commits, docs, issues, PRs.

## Branching

Trunk-based:

- `main` is always in a working state.
- Short-lived branches for work: `feat/<slug>`, `fix/<slug>`,
  `docs/<slug>`, `chore/<slug>`.
- Merge via squash to keep `main` linear and readable.

## Commits

Conventional Commits:

```
<type>(<scope>)?: <short imperative summary>

[optional body: what and why, not how]
```

Types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `tool`.
Scopes (add as the codebase grows): `core`, `mcp`, `ui`, `providers`,
`storage`, `tauri`, `release`, `repo`.

Examples:

- `docs(repo): bootstrap plan, guidelines, and agent skills`
- `feat(core): stream tool-call state transitions to the UI`

## Pull requests

- Use the template in `.github/PULL_REQUEST_TEMPLATE.md`.
- One logical change per PR.
- Link the issue (or describe the motivation if no issue exists).
- The author confirms the checklist before requesting review.

## Issues

Use the templates in `.github/ISSUE_TEMPLATE/` (`bug.md`, `feature.md`).
A good issue states the expected behavior, the actual behavior, and the
environment (OS, app version, provider/model).

## Definition of done

A change is done when:

1. It builds and its tests pass (or it intentionally contains no code).
2. Relevant documentation is updated — including skills and local plan
   docs when they describe the changed behavior.
3. No file under `docs/plan/` is staged for commit (it must remain
   untracked).
4. No secrets, credentials, or personal/company-sensitive material are
   included.

## Pre-development note

Until Phase 1 starts, "contributing" means plan and tooling changes only.
There is no build or test suite yet — the definition of done still
applies where relevant.
