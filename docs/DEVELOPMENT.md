# Development standards

Engineering rules for jd-harness. Process rules (branches, commits, PRs)
live in `CONTRIBUTING.md`; this file covers how we write code.

## General

- **TypeScript, strict mode.** `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes` on. No implicit `any`. No non-null
  assertions unless a comment justifies each.
- **Rust** (Tauri shell only): `rustfmt` defaults, `clippy` clean for new
  code.
- Formatting is enforced with Prettier (`pnpm format`, `pnpm format:check`).
  Typecheck, tests, and the frontend build run in CI on every push and PR.
- Prefer boring, explicit code. The core must stay small and readable —
  that is a product goal, not just a preference.

## Architecture invariants

These hold for the implemented code; breaking one requires a new decision
entry in the local `docs/plan/06-decisions.md` when that directory exists:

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
  (ask-by-default; allowlists are opt-in and per-project). An explicit
  deny rule always wins.
- File tools are confined to the session workdir, including symlinks and
  not-yet-existing paths. `web_fetch` rejects private/loopback targets.
- `bash` runs with a filtered environment: secret-looking variables and
  shell/library startup hooks are removed.
- Tool output is truncated before entering the model context and captured
  in bounded buffers.
- Logs redact API keys, tokens, and authorization headers by default.
- Dependencies are added deliberately: check license compatibility with
  the proprietary/internal-only project license and maintenance status
  first.

## Testing

- Unit tests for pure core logic (context compaction, permission rules,
  message shaping) — fast, no network.
- Provider adapters are tested against recorded fixtures — no live keys
  in CI, no accidental spend.
- The MCP client is tested against a locally spawned reference server
  (stdio) — including the `input_required` (MRTR) retry path.
- Desktop reducer/state tests cover streaming, reasoning, turn status, and
  tool-call upserts without a browser.
- The agent loop gets golden/trace tests: given a scripted provider
  response sequence, assert the observable event stream.
- Rust unit tests cover shell-side validation; a real core sidecar smoke
  exercises the JSON Lines protocol end to end.
- **Pending:** full Tauri WebDriver e2e (`tauri-driver` + WebKitWebDriver)
  is not implemented yet. Current coverage is component/state tests, the
  core stdio smoke, engine integration tests, and Rust unit tests.

## Documentation

- Code comments explain _why_, not _what_.
- Behavioral changes update the relevant `.opencode/skills/` file in the
  same change.
- Plan docs under `docs/plan/` stay in sync with reality when the local
  directory exists; they are local and untracked, so update them whenever
  the roadmap or decisions change.

## MCP policy

- Target spec: `2026-07-28` (stateless-first). New code never adopts
  features deprecated by that spec: roots, sampling, logging, the legacy
  HTTP+SSE transport, or Dynamic Client Registration (use CIMD instead).
- Prefer official SDKs: TypeScript, Python, Go, C# (Tier 1), Rust (beta).
- Servers receive the minimum context they need — never the full
  conversation.
