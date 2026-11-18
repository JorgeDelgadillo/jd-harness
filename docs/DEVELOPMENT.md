# Development standards

Engineering rules for jd-harness. Process rules (branches, commits, PRs)
live in `CONTRIBUTING.md`; this file covers how we write code.

## General

- **TypeScript, strict mode.** `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes` on. No implicit `any`. No non-null
  assertions unless a comment justifies each.
- **Rust** (Tauri shell only): `rustfmt` defaults, `clippy` clean for new
  code.
- Formatting/linting tooling is chosen and wired up at the start of
  Phase 1; until then, follow the style of existing files.
- Prefer boring, explicit code. The core must stay small and readable —
  that is a product goal, not just a preference.

## Architecture invariants

These hold from Phase 1 onward; breaking one requires a new decision
entry in `docs/plan/06-decisions.md` (local):

1. The **UI never talks to LLM providers directly** — all model traffic
   goes through the core.
2. The core is **transport-agnostic**: same behavior when driven by the
   GUI, a CLI, or tests.
3. **Every tool execution passes the permission gate** — native tools and
   MCP tools alike; no bypass path exists.
4. Secrets live in the **OS keychain** and are never logged, cached in
   plaintext, or written to session storage.
5. **MCP is the extension mechanism.** New integrations are MCP servers;
   the core grows only when a capability cannot be expressed as one.

## Security rules

- Destructive or side-effecting tools require explicit user approval
  (ask-by-default; allowlists are opt-in and per-project).
- Tool output is truncated before entering the model context.
- Logs redact API keys, tokens, and authorization headers by default.
- Dependencies are added deliberately: check license compatibility (see
  the open licensing question in the local decision log) and maintenance
  status first.

## Testing

Standards apply once code exists (Phase 1+):

- Unit tests for pure core logic (context compaction, permission rules,
  message shaping) — fast, no network.
- Provider adapters are tested against recorded fixtures — no live keys
  in CI, no accidental spend.
- The MCP client is tested against a locally spawned reference server
  (stdio) — including the `input_required` (MRTR) retry path.
- The agent loop gets golden/trace tests: given a scripted provider
  response sequence, assert the observable event stream.

## Documentation

- Code comments explain *why*, not *what*.
- Behavioral changes update the relevant `.opencode/skills/` file in the
  same change.
- Plan docs under `docs/plan/` stay in sync with reality; they are local
  and untracked, so update them whenever the roadmap or decisions change.

## MCP policy

- Target spec: `2026-07-28` (stateless-first). New code never adopts
  features deprecated by that spec: roots, sampling, logging, the legacy
  HTTP+SSE transport, or Dynamic Client Registration (use CIMD instead).
- Prefer official SDKs: TypeScript, Python, Go, C# (Tier 1), Rust (beta).
- Servers receive the minimum context they need — never the full
  conversation.
