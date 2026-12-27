# External agent backends — design and implementation plan

> **Status:** OpenCode (M1–M3) and the three M4 CLI backends are implemented. Updated 2026-12-19.
>
> **Scope:** add an `AgentBackend` layer to jd-harness so a session can be
> delegated to an external coding agent instead of the native agent loop.
> The Rust desktop core supports OpenCode, Claude Code, Codex and Google Antigravity.
>
> **CLI implementation (2026-12-19)**
>
> - `jd-core/src/engine/cli` starts one child per turn in the project directory.
>   Codex uses `app-server` over stdio with `thread/start`, `thread/resume` and
>   `turn/start`. Claude Code uses bidirectional stream JSON and `--resume`.
> - Google Antigravity uses [`agy acp`](https://antigravity.google/docs/cli/acp/)
>   over JSON-RPC 2.0. It creates or loads the project session before sending
>   `session/prompt`. The core ignores replayed history during `session/load`
>   and accepts only one-time permission options. The picker reads `agy models`.
> - `cli.status` checks the installed executable, login and model catalog.
>   `session.setCliModel` changes the session override. SQLite migration 12
>   adds nullable `cli_session_id` and `cli_model` columns. The desktop sees
>   only the model override. Login remains in the official CLI.
> - Each CLI receives the new prompt and owns the remote conversation. The
>   core mirrors text and usage, streams tool activity and forwards approval
>   requests for a single decision. Unsupported requests fail closed.
> - Run `node scripts/smoke-cli-agents.mjs` after building the debug Rust core
>   to exercise all three protocols without signing in.
>
> **Implementation notes (2026-11-20):**
>
> - `packages/opencode` hosts the local `opencode serve` process, maps
>   models/auth, creates sessions, prompts, maps events, and replies to
>   permissions. It never reads OpenCode credentials.
> - Sessions carry `backend` and `opencode_session_id` (storage v4). The
>   default backend for new sessions is `config.agentBackend`.
> - Text, tool calls, permissions, usage, abort, and transcript mirroring
>   work through the real OpenCode 2.2.2 + OpenCode Go API. Verified with
>   `opencode-go/hy4-flash-free`: text stream, shell tool call, and usage.
> - Live progress is richer: `session.reasoning.*` streams into a Thinking
>   block, `session.tool.input.*` feeds a one-line input preview, completed
>   calls remain in the turn activity list (with duration), and
>   `session.status`/`session.step.started` drive Thinking/retry states.
>   Verified with `opencode-go/deepseek-v4.1-flash` (reasoning + shell).
> - Completion is driven by `session.execution.succeeded/failed/interrupted`
>   (the server did not emit `session.idle` in headless prompts); `idle` is a
>   fallback with a short timer.
> - Abort uses `session.interrupt({ sessionID })`; a `session.command`
>   interrupt and `session.inbox.cancel` are fallbacks. Verified against the
>   real server (execution ends with `interrupted`).
> - Mid-session model switching uses `session.switchModel` and
>   `session.setOpenCodeModel`.
> - In-app OpenCode device login is implemented: `integration.oauth.connect`
>   returns a URL and code, the core opens the browser, the UI polls
>   `integration.oauth.status`, and completion refreshes auth/models. The CLI
>   flow remains available.
> - Account management (activate/remove OpenCode credentials) and a local
>   server restart (“Restart + clear cache”) are in Settings; this is the
>   supported way to switch away from a stale API key without deleting
>   OpenCode's data directory.
> - Cumulative OpenCode usage is persisted in `opencode_usage_state` so
>   restarting the app does not double-count.
> - Remaining: external server URL/password, embedded login PTY (the in-app
>   device flow is done), and a reconnect soak
>   test.
>
> **Why this document exists:** the owner wants a T3 Code–style integration
> where jd-harness uses the agents and subscriptions already signed in on the
> machine, without copying OAuth tokens or reimplementing provider auth.
> This document is the source of truth for continuing that work later.

Related documents:

- `docs/DEVELOPMENT.md` — engineering standards.
- `docs/plan/` — local-only roadmap and decisions (git-ignored).
- `README.md` — provider setup and MCP integration.
- OpenCode v2 docs: <https://opencode.ai/v2/docs/>
- T3 Code docs: <https://github.com/pingdotgg/t3code/tree/main/docs>
- T3 Code OpenCode provider notes:
  <https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-opencode.md>
- Anthropic legal/compliance:
  <https://code.claude.com/docs/en/legal-and-compliance>

---

## 1. Summary

jd-harness currently owns the whole agent loop:

```text
UI ⇄ core (agent loop, permissions, tools) ⇄ LlmProvider (Anthropic, OpenAI, …)
```

That is the right default: we control the context, tools, permissions, and
persistence. But some users already pay for coding agents and want to use
**those agents' own login and model access**. Reimplementing their OAuth
(e.g. Claude.ai or ChatGPT subscriptions) is not permitted by the upstream
providers and would put accounts at risk.

The T3 Code approach is different and legal: it is a **control plane** for
agents the user already installed and signed in to. It starts or connects to
the agent, sends prompts, streams events, and answers permission requests. It
never reads or copies the agent's credentials.

Each session selects a backend.

```text
Session
  └─ AgentBackend
       ├─ native    → current engine loop + LlmProvider + native/MCP tools
       ├─ opencode  → OpenCode server/SDK (this document, first)
       ├─ claude    → official Claude Code CLI (stream JSON)
       ├─ codex     → official Codex CLI (app-server)
       └─ antigravity → official Google Antigravity CLI (agy acp)
```

The UI, persistence, sessions, and permission modal stay the same. Only the
turn executor changes.

---

## 2. How T3 Code does it (reference)

Facts from T3 Code's documentation and repository:

- T3 Code describes itself as “the open-source control plane for coding
  agents”. It runs agents on the user's machine.
- It supports Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity,
  Kiro, Pi, Muse Code, fx, and generic ACP agents.
- Its marketing claim is explicit: **“T3 Code does not resell tokens. It drives
  the agents you are already signed in to.”**
- Provider setup is done in the agent's own CLI:
  - Claude Code: `claude auth login`
  - Codex: `codex login`
  - OpenCode: `opencode auth login`
  - Cursor: `agent login`
  - etc.
- For OpenCode specifically:
  - T3 Code requires an installed OpenCode (1.14.19+ or 2.0.18+).
  - It can start OpenCode locally or connect to an existing server with a URL
    and password.
  - It controls sessions, models, prompts, commands, skills, and permission
    requests through the OpenCode server API.
  - Changing an OpenCode login is followed by “Refresh provider status”; the
    credentials stay in OpenCode.
- For Claude Code and Codex, T3 Code controls the official CLIs (or ACP
  adapters). It does not extract their tokens.
- T3 Code's thread model lets a user choose an agent/model per thread and
  switch models mid-thread.

The lesson: **the agent is the unit of authentication and model access**, not
jd-harness. jd-harness should be the UI and session store around it.

---

## 3. Policy constraints

These constraints shape the design. They are not optional.

### 3.1 Anthropic / Claude

Anthropic's legal and compliance page says, in substance:

- Subscription OAuth is intended for Claude Code and native Anthropic apps.
- Third-party developers may **not** offer Claude.ai login in their own apps,
  nor route Free/Pro/Max credentials through their products.
- Developers should use an Anthropic API key or a supported cloud provider.
- Customers may use the official Claude Code CLI with their own subscription.

Consequences:

- **Do not** implement “Sign in with Claude” in jd-harness.
- **Do not** read `~/.claude` credentials or copy OAuth tokens.
- **Do not** use OpenCode (or any other intermediary) as a way to route a
  Claude Pro/Max login through jd-harness. The upstream provider policy still
  applies.
- The permitted route is a **Claude Code backend** that runs the official
  `claude` CLI the user signed in to, or an Anthropic API key.

### 3.2 OpenAI / Codex

ChatGPT subscription authentication is tied to Codex. Third-party apps should
use an OpenAI API key or drive the official Codex CLI. The same logic applies:
do not copy `~/.codex` tokens into jd-harness.

### 3.3 OpenCode

- OpenCode Console / OpenCode Go / Zen API keys are a legitimate OpenCode
  product and can be used through OpenCode.
- API keys for Anthropic/OpenAI/OpenRouter/etc. configured inside OpenCode are
  fine if the upstream provider allows that use.
- A Claude Pro/Max login inside OpenCode is still a Claude subscription
  credential; using it through jd-harness would not become allowed merely
  because OpenCode is the intermediary.
- jd-harness must never read OpenCode's `auth.json` or `opencode.db`.

### 3.4 Product rule

Agent backends are **BYO agent**:

> The user installs and authenticates the agent. jd-harness detects it, runs
> it, and displays/controls it. Credentials never enter jd-harness storage.

This is the same contract T3 Code offers.

---

## 4. Architecture

### 4.1 Current layers

| Layer                    | Responsibility                                                        |
| ------------------------ | --------------------------------------------------------------------- |
| `packages/contracts`     | Shared types and wire protocol                                        |
| `packages/core`          | Agent loop, permissions, sessions, native tools                       |
| `packages/providers`     | Direct model adapters (Anthropic, OpenAI, Google, OpenRouter, Ollama) |
| `packages/mcp`           | MCP host and bridged tools                                            |
| `packages/storage`       | SQLite sessions, messages, usage, summaries                           |
| `apps/desktop`           | React UI + Tauri shell                                                |
| `apps/desktop/src-tauri` | Process lifecycle, keychain, relay                                    |

`LlmProvider` is a **model** abstraction: it receives messages/tools and
returns text/tool-call events. It does not own a project, tools, or a session.

### 4.2 New `AgentBackend` layer

`AgentBackend` is an **execution** abstraction. It receives a user turn and
emits normalized events. It may internally be our own loop or a remote agent.

```text
Engine
  ├─ native backend
  │    └─ runTurn(): LlmProvider.stream() + Tool.execute() + PermissionEngine
  └─ opencode backend
       └─ OpenCodeHost.prompt() + event mapping
```

The engine remains the owner of:

- jd-harness sessions and transcripts (SQLite),
- the UI event stream,
- the permission modal,
- usage/cost logging,
- abort plumbing.

The backend owns:

- model access and authentication (OpenCode/Claude/Codex/Antigravity),
- its own tool execution and internal context,
- its own permission policy,
- its own session state.

We **mirror** the external agent's transcript into our SQLite so the UI,
search, export, branch, and usage features keep working. OpenCode remains the
source of truth for its own session.

### 4.3 Per-session backend

The backend is chosen when a jd-harness session is created:

- `config.agentBackend` is the default for new sessions.
- `sessions.backend` stores `native | opencode`.
- `sessions.model` stores the selected model (native slug or
  `providerID/modelID` for OpenCode).
- The backend cannot change after the first message; the UI disables the
  selector once the transcript has content. Changing agents means a new
  session.
- Existing native sessions keep working unchanged.

Why per session: a native transcript and an OpenCode transcript have different
tool/permission semantics; mixing them in one thread is confusing and can send
an inconsistent context to either agent.

### 4.4 Normalized event contract

All backends emit the same `CoreEventMap` events:

- `message.delta` → streaming assistant text
- `message.completed` → persisted assistant message
- `toolcall.updated` → tool-call cards
- `permission.requested` / `permission.resolved` → the existing modal
- `turn.started` / `turn.completed` / `turn.aborted`
- `usage.updated` → token/cost counter
- `log` → warnings/errors

The UI must not need to know which backend produced them. Backend-specific
metadata (e.g. OpenCode permission IDs) stays inside the core.

---

## 5. OpenCode backend

### 5.1 Versions and detection

Target **OpenCode 2.x** first. Tested locally with `opencode v2.2.2`.
T3 Code requires OpenCode 2.0.18+; use that as the minimum, and show a clear
error for 1.x (limited support later).

Detection:

1. `opencode` on `PATH`.
2. Alternatively `@opencode/cli` (v2) installed globally; the binary name is
   still `opencode`.
3. Run `opencode --version`; parse `vX.Y.Z`.
4. Run `opencode auth list` only for display/debug. Do **not** parse or store
   secrets. After the server starts, prefer `client.credential.list()` and
   `client.provider.list()` for structured auth/provider state.

If the binary is missing:

- Settings shows “OpenCode not found”.
- Offer install instructions (link to OpenCode docs), no auto-install in v1.

### 5.2 Server lifecycle (local mode)

Start a local server owned by the jd-harness core process:

```text
opencode serve --hostname 127.0.0.1 --port <free-port>
```

Steps:

1. Allocate a free loopback port (bind a temporary TCP server to port 0,
   read the port, close it; race is acceptable, retry on failure).
2. Spawn the process with `cwd` set to the app data directory or repo root;
   capture stdout/stderr to the core log (stderr).
3. Poll `GET /global/health` until `{ healthy: true, version }` or timeout
   (e.g. 10 s).
4. Create the v2 client:

   ```ts
   import { OpenCode } from "@opencode/client";
   const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}` });
   ```

5. Keep a single event subscription for the lifetime of the server.
6. On app shutdown / core restart, kill the child and close the subscription.
7. External mode (later): `opencode.mode = "external"`, `url`, and an optional
   password stored in the OS keychain. Do not kill an external server.

Security defaults:

- Bind to `127.0.0.1` only.
- Do not enable CORS wildcards.
- Do not expose the server to the LAN in v1.
- If a password is configured, pass it via `OPENCODE_SERVER_PASSWORD` and use
  HTTP basic auth; store the password in the keychain, never in `config.json`.
- Never write tokens/passwords to logs.

### 5.3 Authentication

The user authenticates outside jd-harness:

```bash
opencode auth login
# or, for OpenCode Console/Go/Zen:
opencode auth login opencode
```

jd-harness:

- starts the server (which reads OpenCode's own credential store),
- calls `client.credential.list()` and `client.provider.list({ location })`
  to display which providers are connected,
- never reads `~/.local/share/opencode/auth.json`, the SQLite DB, or keychain
  entries owned by OpenCode,
- offers a **Refresh** button that re-queries the server after the user
  logs in.

An embedded terminal/PTY for `opencode auth login` is future work. For v1 the
Settings card shows the exact command and a copy button (or plain text).

### 5.4 Model catalog

Use the OpenCode server as the source of truth:

```ts
const result = await client.model.list({ location: { directory: workdir } });
// result.data: ModelInfo[]
```

Map OpenCode `ModelInfo` to jd-harness `ModelInfo`:

| OpenCode                           | jd-harness                                 |
| ---------------------------------- | ------------------------------------------ |
| `${providerID}/${modelID}`         | `id`                                       |
| `name`                             | `name`                                     |
| `limit.context`                    | `contextLength`                            |
| `cost[0].input` / `cost[0].output` | `inputPricePerMTok` / `outputPricePerMTok` |
| `capabilities.tools`               | tool-capable flag (if we add one)          |
| `enabled`                          | filter disabled models                     |

Filtering:

- Default: chat models with tools enabled.
- Keep the raw `providerID` and `modelID` for the actual session/prompt calls.
- Model IDs are opaque; never assume they are Anthropic-style slugs.

Refresh triggers:

- OpenCode status refresh in Settings.
- After `credential.updated` / `provider.updated` / `model.updated` events.
- On first session creation with the OpenCode backend.

### 5.5 Session mapping

For each jd-harness session with `backend = opencode`:

1. On first prompt (or at creation), call:

   ```ts
   const openCodeSession = await client.session.create({
     location: { directory: session.workdir },
     title: session.title || "jd-harness session",
     model: { providerID, id: modelID },
   });
   ```

2. Persist `openCodeSession.id` in `sessions.opencode_session_id`.
3. On app restart, reuse the stored ID. Check it with
   `client.session.get({ sessionID })`; if it no longer exists, create a new
   one and log a warning.
4. Do not use OpenCode's session list as the UI source of truth. Our SQLite is
   the transcript shown in jd-harness; OpenCode is the execution source.
5. On jd-harness session delete, optionally call
   `client.session.remove({ sessionID })` after asking/if the backend is
   healthy. If the server is gone, ignore.
6. Branch/export operate on our mirrored transcript, not OpenCode's session.

### 5.6 Prompt lifecycle and event mapping

One event subscription per server, fanned out by `sessionID`:

```ts
for await (const event of client.event.subscribe()) {
  // event.type, event.data
}
```

The promise client exposes `event.subscribe()` as an async iterable. The
subscription is live-only: no replay and no automatic reconnection. See §5.11.

Prompt:

```ts
const inbox = await client.session.prompt({
  sessionID: openCodeSessionId,
  text: userText,
});
```

`inbox.id` is the queued prompt ID; keep it for cancellation if the turn is
still queued.

Event mapping (v2 event names from `@opencode/client`):

| OpenCode event                                | Normalized handling                                                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.text.delta`                          | Accumulate `data.delta`; emit `message.delta` with our assistant message ID.                                                                               |
| `session.text.started` / `session.text.ended` | Optional: track message boundaries; no UI event needed.                                                                                                    |
| `session.reasoning.started/delta`             | Emit `message.reasoning.delta`; the UI shows a live Thinking block (separated per step).                                                                   |
| `session.tool.input.started`                  | Record `data.id → data.name` for the turn. Emit a running tool call placeholder.                                                                           |
| `session.tool.input.delta` / `ended`          | Accumulate the partial JSON input; emit `toolcall.updated` with a live `detail` preview (command/path/pattern).                                            |
| `session.tool.called`                         | Use the name map plus `data.input`; emit `toolcall.updated` with state `running` and the parsed input. `data.executed` tells whether OpenCode executed it. |
| `session.tool.success`                        | Join `data.content` text blocks; emit `toolcall.updated` with `done`, the result, and duration; keep the tool result for the mirrored transcript.          |
| `session.tool.failed`                         | Emit `failed` with `data.error.description` and any content.                                                                                               |
| `session.tool.progress`                       | Optional; v2 often only carries a shell ID. The live UI uses input detail instead.                                                                         |
| `permission.asked`                            | Emit `permission.requested`; store the OpenCode permission ID and session ID.                                                                              |
| `permission.replied`                          | Emit `permission.resolved` (for UI consistency).                                                                                                           |
| `session.usage.updated`                       | Convert `data.cost` and `data.tokens` to usage; see §5.10.                                                                                                 |
| `session.idle`                                | Finalize the turn; emit `turn.completed`.                                                                                                                  |
| `session.execution.failed`                    | Emit `log` error + `turn.completed` with an error state (or a dedicated error event).                                                                      |
| `session.execution.interrupted`               | Finalize as `turn.aborted`.                                                                                                                                |
| `session.execution.started` / `succeeded`     | Optional status; `idle` is the main turn boundary.                                                                                                         |
| `session.status`                              | `retry` emits `turn.status` (attempt/message) and renders in the live activity panel; `busy`/`idle` are informational.                                     |
| `session.step.started`                        | Emit `turn.status: thinking` so the UI shows a Thinking state between steps.                                                                               |
| `session.compaction.*`                        | Show a log/status; our own compaction does not run for OpenCode sessions.                                                                                  |
| `filesystem.changed`                          | Ignore; OpenCode owns file changes.                                                                                                                        |

Tool call identity:

- `session.tool.input.started` is the only event that reliably carries the
  tool **name**. `session.tool.called` carries the input but not the name.
- Keep a per-turn `Map<string, { name, input, state, result }>` keyed by
  `data.id`.
- On success/failure, update the same card.

Mirrored transcript:

- Create one assistant message per OpenCode assistant turn, containing the
  accumulated text and `tool_call` blocks (like the native loop).
- Create a user-role message containing `tool_result` blocks after the turn
  (or as results arrive) so search/export have the results.
- If the turn ends with no text and no tools, do not persist an empty message.
- Use OpenCode's `assistantMessageID` only as an internal correlation key; our
  message IDs remain ours.

### 5.7 Permissions

OpenCode emits:

```json
{
  "type": "permission.asked",
  "data": {
    "id": "...",
    "sessionID": "...",
    "action": "bash",
    "resources": ["npm test"],
    "save": ["..."],
    "message": "Run command?"
  }
}
```

Bridge to our `PermissionRequest`:

- `call.name` = `data.action` (e.g. `bash`).
- `call.input` = `{ resources: data.resources, message: data.message }`.
- Keep `opencodeRequestId = data.id` and `opencodeSessionId` in an internal map.
- Render the existing modal; add a small “OpenCode policy” label so the user
  knows the decision is forwarded to OpenCode, not enforced by our
  `PermissionEngine`.

Reply:

```ts
await client.permission.reply({
  sessionID: openCodeSessionId,
  requestID: openCodeRequestId,
  decision: "once" | "always" | "reject",
});
```

Mapping:

| jd-harness decision     | OpenCode reply                                                                  |
| ----------------------- | ------------------------------------------------------------------------------- |
| allow, remember = false | `once`                                                                          |
| allow, remember = true  | `always`                                                                        |
| deny                    | `reject`                                                                        |
| auto-approve mode       | `once` (or `always` if the user’s OpenCode rule should persist; default `once`) |

Notes:

- Do not write our own permission rules for OpenCode actions; OpenCode enforces
  its own rules. Our modal is a UI bridge.
- If the user aborts the turn, reject any outstanding OpenCode permissions.
- If OpenCode replies with an unknown request ID, log and ignore.
- Auto-approve in jd-harness should skip the modal and reply automatically.

### 5.8 Abort

Two cases:

1. The prompt is still queued:
   `client.session.inbox.cancel({ sessionID, inboxID })` where `inboxID` is the
   `id` returned by `session.prompt`.
2. The prompt is executing:
   `client.session.interrupt({ sessionID })` (verified). Fallbacks:
   `session.command({ name: "session.interrupt" })` and
   `session.inbox.cancel({ sessionID, inboxID })` for queued prompts.

After abort:

- Wait for `session.execution.interrupted` or `session.idle` (bounded timeout).
- Finalize the mirrored turn and emit `turn.aborted`.
- Reject outstanding permissions.

### 5.9 Usage and cost

`session.usage.updated`:

```ts
{
  sessionID,
  cost: number, // USD, cumulative for the session
  tokens: {
    input, output, reasoning,
    cache: { read, write }
  }
}
```

OpenCode reports **cumulative session values**, not per-turn deltas. Keep the
last recorded values per OpenCode session and store the difference:

```text
delta = current - previous
```

Record usage with:

- provider = `opencode`
- model = `${providerID}/${modelID}`
- input/output tokens
- cost = `delta.cost` (if OpenCode provides it)
- cache tokens (optional extra fields; our usage table may need a migration
  later)

Avoid double counting across reconnects/replays. If a value goes backwards
(session reset), treat the new value as the delta from zero.

If OpenCode does not report cost for a model, mark the turn as unpriced (same
as the native provider path).

### 5.10 Reconnection and missed events

`client.event.subscribe()` is live-only:

- No replay of missed events.
- The stream ends on server failure.
- Subscribers must reconnect.

Strategy:

1. Keep a supervisor that reconnects with exponential backoff while the
   OpenCode server is healthy.
2. Track the active turn per session.
3. On reconnect:
   - call `client.session.get({ sessionID })` to see whether it still exists;
   - call `client.session.context({ sessionID })` or
     `client.message.list({ sessionID })` to reconcile text/tool state;
   - mark the turn as “reconnected” and continue streaming.
4. If the session is busy/idle is ambiguous, prefer `session.idle` plus a
   bounded timeout. Never leave the UI in `turnActive` forever.
5. Events from sessions not owned by jd-harness are ignored.

### 5.11 Errors and statuses

| Condition                  | UI / behavior                                               |
| -------------------------- | ----------------------------------------------------------- |
| `opencode` not found       | Settings card: “Not installed”; disable OpenCode backend.   |
| Version < 2.0.18           | “Unsupported version”; show required version.               |
| Server fails to start      | Status failed with stderr tail; native backend still works. |
| Health timeout             | Kill child, report timeout, retry button.                   |
| No credentials             | “Run `opencode auth login`”; models list may be empty.      |
| No models                  | Disable prompt; suggest refresh.                            |
| Model rejected             | Show the provider error; keep the session usable.           |
| Session missing on restart | Recreate and warn; do not silently lose the mapping.        |
| Event stream dropped       | Reconnect; reconcile; log.                                  |
| Permission unknown         | Log and ignore.                                             |
| Prompt failed              | Emit error log + end turn; keep transcript.                 |

All errors go to the core stderr log and to the UI status card; never include
tokens.

### 5.12 Security checklist

- [ ] Server binds `127.0.0.1` only.
- [ ] Random/free port, not a predictable one.
- [ ] Optional password via keychain and `OPENCODE_SERVER_PASSWORD`.
- [ ] No CORS wildcard.
- [ ] Child process killed on app shutdown.
- [ ] No reads of OpenCode `auth.json`/DB/keychain.
- [ ] No tokens in logs or `config.json`.
- [ ] Permission replies only for known request IDs from the active session.
- [ ] Validate external server URL (`http`/`https`, loopback or explicit
      user opt-in) before connecting.
- [ ] Do not forward arbitrary environment variables to the child beyond what
      OpenCode needs; inherit the user environment intentionally.

---

## 6. Contracts

Add to `packages/contracts`:

```ts
export type AgentBackend = "native" | "opencode";
```

`Session`:

```ts
export interface Session {
  id: string;
  title: string;
  workdir: string;
  backend: AgentBackend;
  model: string;
  createdAt: string;
  updatedAt: string;
}
```

OpenCode status:

```ts
export interface OpenCodeStatus {
  available: boolean;
  version: string | null;
  binary: string | null;
  authenticated: boolean;
  serverUrl: string | null;
  running: boolean;
  error: string | null;
  providers: Array<{ id: string; name: string; authenticated: boolean }>;
}
```

Commands (names are proposals; adjust while implementing):

- `backend.get` → current default backend and session backend.
- `backend.set` → set the default for new sessions.
- `session.setBackend` → only allowed while the session has no messages.
- `session.setModel` → per-session model.
- `opencode.status` → detect/start? Prefer `opencode.status` read-only.
- `opencode.refresh` → detect, start/reconnect, refresh auth/models.
- `opencode.models` → list for a workdir.
- `opencode.restart` → restart the local server.

Events:

- `opencode.status` → `{ status: OpenCodeStatus }`.
- Existing `usage.updated`, `permission.*`, `toolcall.*` are reused.

Config shape:

```json
{
  "agentBackend": "native",
  "opencode": {
    "mode": "local",
    "url": null,
    "passwordKey": null
  }
}
```

For M1, only `mode: "local"` is implemented.

---

## 7. Storage

Migration v4 (append to `packages/storage/src/db.ts`):

```sql
ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'native';
ALTER TABLE sessions ADD COLUMN model TEXT;
ALTER TABLE sessions ADD COLUMN opencode_session_id TEXT;
```

Rules:

- `backend` is captured at session creation from `config.agentBackend`.
- `model` is captured from `config.model` at creation and can be changed with
  `session.setModel`.
- `opencode_session_id` is internal; never expose it in the UI.
- Add indexes only if needed.
- Existing sessions default to `native` and `model = NULL` (fall back to
  `config.model`).

---

## 8. Core engine routing

`EngineDeps` gains:

```ts
opencode?: OpenCodeHost;
```

`sendMessage`:

```ts
if (session.backend === "opencode") {
  void this.runOpenCodeTurn(session, content, turn);
  return { ok: true };
}
void this.runTurn(session, content, turn);
```

`runOpenCodeTurn` responsibilities:

1. Append the user message and emit `message.completed` (same as native).
2. Ensure the OpenCode server/session mapping.
3. Call `opencode.prompt(session, text, model)`.
4. Subscribe to normalized events and emit core events.
5. Persist the mirrored assistant/tool messages.
6. Record usage deltas.
7. Finalize/abort the turn.

`respondPermission`:

- Check the native `turn.permissionWaiters` first.
- Else check the OpenCode pending permission map and call
  `opencode.replyPermission(...)`.

`abortTurn`:

- Abort the native controller if present.
- Else call `opencode.abort(session)`.

`getConfig` / `config.get`:

- Include `agentBackend`, `opencodeStatus`, and the session backend.

Do not merge OpenCode tools into `mergedTools()`; the native tool registry is
not involved in OpenCode sessions.

---

## 9. UI

### 9.1 Settings → Connections

Add an **Agents** section above or below the model providers:

- **Native** card: current behavior (provider keys, model).
- **OpenCode** card:
  - detected binary path and version,
  - auth state (`credential.list`/`provider.list`),
  - local server URL / running state,
  - “Refresh” button,
  - “Run `opencode auth login`” instruction,
  - model count,
  - external server mode (later).

### 9.2 Bottom bar

- Agent selector: `Native` / `OpenCode`.
  - Sets the default for new sessions.
  - Disabled for a session with messages (show the session's backend instead).
- Model picker:
  - Native → existing provider model list.
  - OpenCode → OpenCode models (`provider/model` labels).
- Provider selector hidden/disabled for OpenCode sessions.
- MCP status/permissions/usage/export/settings remain shared.

### 9.3 Session sidebar

- Small badge `OC` for OpenCode sessions; native sessions unmarked.
- Search/export/branch keep working from the mirrored transcript.

### 9.4 Permission modal

- Same modal.
- For OpenCode requests, show “OpenCode permission” and the action/resources.
- `allow` → `once`, `Always allow` → `always`, `deny` → `reject`.
- Auto-approve replies automatically (`once` by default).

### 9.5 Status/errors

- OpenCode card shows the last error and a retry.
- Bottom bar status chip: `OpenCode ✓` / `OpenCode offline` with a tooltip.
- Core logs include server stderr tail on failure.

---

## 10. Testing

### 10.1 Unit tests (no OpenCode binary)

Create a `OpenCodeClientLike` seam:

```ts
interface OpenCodeClientLike {
  model: { list(input): Promise<{ data: OpenCodeModel[] }> };
  session: { create(input): Promise<OpenCodeSession>; prompt(...): Promise<...> };
  ...
}
```

Tests:

- Model mapping (IDs, context, costs, disabled/tools filtering).
- Event mapping for every row in §5.6 using recorded fixtures.
- Tool name correlation (`input.started` before `called`).
- Permission mapping (`once`/`always`/`reject`, auto-approve).
- Usage delta calculation across cumulative events and reconnects.
- Session mapping: create once, reuse on restart, recreate on missing.
- Abort: queued vs executing.
- Error paths: missing binary, version too old, health timeout, no auth, no
  models, stream drop.

### 10.2 Integration tests (binary available)

Gate on `OPENCODE_BIN` or `command -v opencode`:

- Start `opencode serve` on a random port.
- Wait for `/global/health`.
- `model.list` returns a shape (may be empty if not logged in).
- Create a session in a temp directory; verify `session.get`.
- Do **not** send a model prompt in CI (cost/flakiness). Use a fake client
  for prompt/event tests.
- Stop the server and verify the child exits.

### 10.3 Manual smoke (owner machine)

1. `opencode --version` → 2.x.
2. `opencode auth list` → at least one credential (OpenCode Console).
3. Start jd-harness, Settings → Connections → OpenCode → Refresh.
4. Verify version/auth/models.
5. Create a session with backend OpenCode.
6. Send a harmless prompt (“Reply with the word pong and do not use tools”).
7. Verify text streaming, turn completion, usage.
8. Send a prompt that triggers a tool/permission; verify the modal and reply.
9. Abort a long turn; verify `turn.aborted`.
10. Restart the app; reopen the session; verify the OpenCode session is reused
    and the transcript persists.

---

## 11. Milestones

### M1 — OpenCode host + status/models (no prompts)

- [x] `packages/opencode` package.
- [x] Binary/version detection.
- [x] Local `opencode serve` lifecycle + health check.
- [x] `@opencode/client` wrapper.
- [x] `credential.list` / `provider.list` / `model.list` mapping.
- [x] Contracts: `OpenCodeStatus`, `OpenCodeModel`, commands.
- [x] Settings → Connections OpenCode card (status, refresh, models count).
- [x] Event/model unit tests; host detection gated on the binary.
- [x] Integration test gated on the binary.

**Acceptance:** OpenCode 2.x detected, server starts/stops cleanly, auth and
model catalog visible, no OpenCode credentials read by jd-harness.

### M2 — OpenCode sessions and prompts

- [x] Migration v4 (`backend`, `opencode_session_id`).
- [x] Create/reuse OpenCode sessions per jd-harness session.
- [x] `runOpenCodeTurn` with text/tool event mapping.
- [x] Mirror transcript into SQLite.
- [x] Abort (`session.interrupt`, verified).
- [x] Bottom bar agent selector + OpenCode model picker.
- [x] Session badge.
- [x] Event/model tests; OpenCode session reuse verified with a real
      server restart smoke.

**Acceptance:** a full OpenCode turn streams text and tool calls into the
jd-harness chat, persists, aborts, and reuses its OpenCode session after a
restart.

### M3 — Permissions, usage, recovery

- [x] `permission.asked` → modal; reply mapping.
- [x] Auto-approve replies.
- [x] Usage deltas and cost log (persisted cumulative state).
- [x] Event-stream reconnect + reconciliation (basic reconnect loop).
- [x] Error/status UI.
- [ ] Tests for permission/usage/reconnect (mapping covered; real permission
      prompt needs a restrictive OpenCode policy).

**Acceptance:** an OpenCode tool permission can be approved/denied from
jd-harness; usage matches OpenCode; a dropped stream recovers without a
duplicated turn.

### M4 — More backends and advanced OpenCode

- [x] Claude Code backend driving the official `claude` CLI.
- [x] Codex backend driving the official `codex` CLI.
- [x] Google Antigravity backend driving the official `agy` CLI.
- [ ] External OpenCode server URL + password.
- [ ] Embedded PTY/terminal for `opencode auth login`.
- [ ] OpenCode commands/skills discovery.
- [ ] Per-session model switching mid-thread.
- [ ] ACP evaluation for generic agents.

---

## 12. File-level plan

```text
packages/opencode/
  package.json
  tsconfig.json
  src/index.ts
  src/host.ts          # lifecycle, server, client, sessions
  src/client.ts        # @opencode/client wrapper + seam
  src/events.ts        # event mapping
  src/models.ts        # model/auth mapping
  src/host.test.ts
  src/events.test.ts
  src/models.test.ts

packages/contracts/src/index.ts   # AgentBackend, status, commands, Session fields
packages/storage/src/db.ts        # migration v4
packages/storage/src/index.ts     # session backend/model/opencode id
packages/core/src/engine.ts       # routing, runOpenCodeTurn, permissions, abort
packages/core/src/main.ts         # host wiring, config persistence
packages/core/src/types.ts        # optional backend interfaces
apps/desktop/src/components/SettingsModal.tsx
apps/desktop/src/components/BottomBar.tsx
apps/desktop/src/components/ModelPicker.tsx   # OpenCode model labels
apps/desktop/src/state.ts
apps/desktop/src/App.tsx
```

Dependencies:

- `@opencode/client` (v2) in `packages/opencode`.
- No new dependency in the frontend.
- Keep the OpenCode seam injectable for tests; do not hard-wire the SDK into
  the engine.

---

## 13. Open questions

1. **OpenCode 1.x support:** target 2.x only in M1? T3 Code supports 1.x with
   limited features. Recommendation: 2.x only, detect and explain 1.x.
2. **Model scope:** per-session model (recommended, matches T3 Code) vs the
   current global model. M2 adds `sessions.model`.
3. **Permission memory:** should `Always allow` in jd-harness create an
   OpenCode saved rule (`save` field) or only reply `always`? Start with
   `always` and let OpenCode decide; add saved rules later.
4. **External server:** M1 local only? Recommendation: local only; external in
   M4 with URL/password validation.
5. **Login UX:** external `opencode auth login` (recommended) vs an embedded
   PTY. Start external; add PTY later.
6. **OpenCode commands/skills:** surface them in the composer slash menu in
   M4, not M1.
7. **MCP overlap:** OpenCode has its own MCP support. For OpenCode sessions,
   use OpenCode's tools/MCP configuration; do not merge our MCP tools into its
   context. Our MCP panel remains for native sessions.
8. **Abort API:** verify whether v2 uses `session.command("session.interrupt")`
   or `session.inbox.cancel`; document the final choice.
9. **Usage schema:** cache token fields are currently not stored; add columns
   later if the cost breakdown needs them.
10. **Session deletion:** should deleting a jd-harness session delete the
    OpenCode session? Recommendation: yes when the server is available, with a
    best-effort call and a log.

---

## 14. References

T3 Code:

- README: <https://github.com/pingdotgg/t3code>
- Install/providers:
  <https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md>
- OpenCode provider:
  <https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-opencode.md>
- ACP providers:
  <https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md>

OpenCode:

- v2 docs: <https://opencode.ai/v2/docs/>
- SDK/client: <https://opencode.ai/docs/sdk/>
- Server/API: <https://opencode.ai/docs/server/>
- Providers/auth: <https://opencode.ai/docs/providers/>
- CLI providers: <https://opencode.ai/v2/docs/cli/providers>

Policy:

- Anthropic legal/compliance:
  <https://code.claude.com/docs/en/legal-and-compliance>
- Anthropic authentication:
  <https://code.claude.com/docs/en/authentication>

Local verification notes (2026-11-19):

- `opencode --version` → `v2.2.2`.
- `opencode auth list` → `OpenCode Console  Default  stored`.
- `@opencode/client` npm version checked: `2.3.2`.
- The v2 client exposes `model.list`, `provider.list`, `credential.list`,
  `session.create/get/prompt/inbox`, `permission.reply`, and
  `event.subscribe`.
