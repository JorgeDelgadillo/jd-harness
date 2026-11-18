# jd-harness

A personal AI harness with a desktop GUI for macOS and Linux — built for
individual use, designed so it can also be deployed internally at a company.

> **Status: pre-development.** This repository currently contains the
> working plan, engineering guidelines, and agent skills. Application code
> lands here when Phase 1 of the roadmap starts.

## What is a harness?

The layer around an LLM that turns it into a useful agent: the agent
loop, tools, permissions, session management, and the UI to observe and
control it. This project is a personal take on that, following a hybrid
strategy:

- **A minimal, self-owned core.** Agent loop, streaming, context
  management, a small set of native tools (files, shell, search), and a
  permission system. Small enough to fully understand and own.
- **MCP for everything else.** GitHub, databases, browsers, and internal
  company systems integrate as [MCP](https://modelcontextprotocol.io)
  servers (spec `2026-07-28`) instead of bespoke adapters.
- **A desktop GUI.** Built with Tauri 2 over native webviews — not a TUI.

Inspiration: [T3 Code](https://github.com/pingdotgg/t3code) (control
plane over coding agents) and
[OpenChamber](https://github.com/openchamber/openchamber) (GUI on top of
the OpenCode agent).

## Repository layout

| Path                   | Purpose                                          |
| ---------------------- | ------------------------------------------------ |
| `AGENTS.md`            | Working guide for AI coding agents in this repo  |
| `CONTRIBUTING.md`      | Process: branching, commits, pull requests      |
| `docs/DEVELOPMENT.md`  | Engineering standards: style, testing, security |
| `docs/plan/`           | Local-only planning docs — **git-ignored**       |
| `.opencode/skills/`    | Skills loadable by OpenCode agents (see below)  |
| `.github/`             | Issue and pull request templates                |

## Planning documents

The full plan — vision, architecture, an MCP primer, the phased roadmap,
enterprise-deployment notes, and the decision log — lives under
`docs/plan/`. Those files are **intentionally untracked** (see
`.gitignore`): they contain personal and company-specific strategy and are
not meant for any remote. If you have a local checkout, start at
`docs/plan/README.md`.

## Skills

| Skill ID                 | Use it for                                            |
| ------------------------ | ----------------------------------------------------- |
| `agent-core`             | Agent loop, streaming, context, permissions, tools    |
| `mcp-client-integration` | The MCP host/client inside the harness                |
| `mcp-server-development` | Writing MCP servers (incl. internal company ones)     |
| `tauri-desktop`          | Tauri 2 shell, IPC, sidecar, platform notes           |
| `release-packaging`      | Versioning, dmg/AppImage/deb builds, distribution     |

## Planned stack

| Layer         | Choice                                           |
| ------------- | ------------------------------------------------ |
| Desktop shell | Tauri 2 (Rust + system webview)                  |
| Frontend      | React or Svelte + Tailwind (decided in Phase 1)  |
| Agent core    | TypeScript, runs as a sidecar process             |
| MCP           | Official TypeScript SDK, spec `2026-07-28`         |
| Storage       | SQLite + OS keychain                             |
| Local models  | Ollama / vLLM (optional, Phase 4)                 |

## License

TBD — tracked as an open question in the decision log (local:
`docs/plan/06-decisions.md`).
