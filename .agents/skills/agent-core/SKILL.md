---
name: Agent Core
description: Work on the jd-harness core engine — agent loop, streaming, context management, permission gating, and native tool execution
---

# Agent Core

Instructions for changes to the core engine. Full architectural context:
`docs/plan/02-architecture.md` (local, if present). Read it before large
changes when available.

## The loop

The core is a single, explicit loop. Do not turn it into a framework:

1. Send conversation + merged tool schemas to the provider (native
   tools + MCP tools).
2. Stream deltas to the UI as events; never buffer a whole turn.
3. For each requested tool call: run the permission gate, execute,
   append the result as a tool-result message.
4. Repeat until the provider produces a final message with no tool
   calls, or the user aborts.

Invariants:

- The loop is cancellable at every await; abort must not corrupt
  session state (persist partial turns atomically).
- Tool results enter the context **truncated** (configurable cap) — the
  model never receives unbounded output.
- Provider errors map to typed failures. Retry with exponential backoff
  for rate-limit/network errors before the first token; surface every
  other failure to the UI.

## Permissions

- Gate every execution — native and MCP tools alike — through the same
  policy engine: `allow` / `deny` / `ask` rules, evaluated per tool and
  per project. The last match wins, except that an explicit deny always
  wins.
- `ask` resolves through a UI prompt; the decision can be remembered
  per-project (for example: always allow `bash(npm test:*)`).
- Destructive patterns are `ask` by default. There is no code path that
  executes a tool without the gate — do not add one, not even
  "temporarily".

## Project ownership

Every session belongs to a Project through `projectId`; the session workdir is derived from that project rather than independently persisted. The desktop GUI must pass an explicit `projectId` for every new session, including backend switches and branches. `workdir` remains accepted for headless compatibility and is canonicalized to an existing absolute directory before creating or reusing a Project.

Use `project.list`, `project.create`, and `project.delete` for project management. Unknown projects or invalid directories must fail without falling back to the core launch directory. The `JD_WORKDIR ?? process.cwd()` fallback is only for headless callers. Schema migrations preserve session ownership and restore foreign-key enforcement after table rebuilds.

## Context management

- Track token usage per turn; compact history when it approaches the
  model's window: summarize older turns into a rolling note, keep the
  most recent turns verbatim.
- Compaction is additive metadata on the session, not a rewrite of
  stored history — the transcript stays lossless on disk.

## Native tools

Minimum set: `read_file`, `write_file`, `edit_file`, `bash` (ask by
default), `grep`/`glob`, `web_fetch`. File tools are confined to the
session workdir. Anything
beyond this belongs in an MCP server, not the core — resist adding
tools here.

## Testing

- Golden/trace tests: scripted provider responses drive the loop; assert
  the emitted event stream (deltas, tool-call states, permission asks).
- Permission engine: table-driven unit tests for rule matching.
- No live provider calls in tests — use fixtures.
