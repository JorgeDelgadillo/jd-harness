# jd-harness

A personal AI harness with a desktop GUI for macOS and Linux — built for
individual use, designed so it can also be deployed internally at a company.

> **Status: active development. Phases 1–3 are implemented and the
> OpenCode backend is working.** Streaming chat with Markdown,
> permission-gated native tools,
> persistent sessions, keychain secrets, multi-provider support (Anthropic,
> OpenRouter, OpenAI, Google, Ollama), usage/cost breakdown, session
> search/branch/export, MCP over stdio and Streamable HTTP (OAuth +
> elicitation), `.deb`/AppImage packaging, and an OpenCode agent backend
> (OpenCode Go models, tools, permissions) with Files/Changes side panels.
> See Troubleshooting for the WebKitGTK/Wayland workaround.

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

| Path                      | Purpose                                                   |
| ------------------------- | --------------------------------------------------------- |
| `packages/contracts/`     | Shared domain + protocol types (UI ⇄ core)                |
| `packages/core/`          | Agent engine: loop, permissions, native tools             |
| `packages/providers/`     | LLM adapters (Anthropic first) + scripted fake            |
| `packages/opencode/`      | OpenCode agent backend (server, models, events)           |
| `packages/storage/`       | SQLite persistence (sessions, usage, rules)               |
| `apps/desktop/`           | Desktop frontend (React + Tailwind over Tauri 2)          |
| `apps/desktop/src-tauri/` | Rust shell: sidecar lifecycle + keychain bridge           |
| `AGENTS.md`               | Working guide for AI coding agents in this repo           |
| `CONTRIBUTING.md`         | Process: branching, commits, pull requests                |
| `docs/DEVELOPMENT.md`     | Engineering standards: style, testing, security           |
| `docs/design/`            | Architecture and integration design notes                 |
| `docs/plan/`              | Local-only planning docs — **git-ignored, may be absent** |
| `.opencode/skills/`       | Skills loadable by OpenCode agents (see below)            |
| `.github/`                | Issue and pull request templates                          |

## Development

Requires Node ≥ 22 and pnpm ≥ 12.

```sh
pnpm install          # workspace dependencies
pnpm format           # Prettier
pnpm test             # vitest: engine, permissions, tools, storage, UI state
pnpm typecheck        # strict tsc across all packages
pnpm build            # packages + frontend
pnpm smoke:core       # real core sidecar over JSON Lines (after build)
pnpm dev              # frontend only (vite, port 1420)
```

Running the desktop app additionally needs the
[Tauri 2 prerequisites](https://tauri.app/start/prerequisites/)
(Rust toolchain; on Linux: `libwebkit2gtk-4.1-dev` and friends):

```sh
pnpm desktop          # builds the core sidecar, then runs the Tauri shell
```

**Testing note:** full Tauri WebDriver e2e is still pending. CI currently
covers component/state tests, a real core stdio smoke, engine integration
tests, Rust unit tests, `cargo check`, and `rustfmt`.

On first run the app asks for your provider API key and stores it in
the OS keychain (macOS Keychain / libsecret on Linux).

Providers are selected in `~/.local/share/jd-harness/config.json`
(macOS: `~/Library/Application Support/jd-harness/`), or from the
provider dropdown in the header:

```json
{ "provider": "openrouter", "model": "anthropic/claude-sonnet-5.5" }
```

| Provider              | Secret key name      | Default model                 |
| --------------------- | -------------------- | ----------------------------- |
| `anthropic` (default) | `anthropic_api_key`  | `claude-sonnet-5-5`           |
| `openrouter`          | `openrouter_api_key` | `anthropic/claude-sonnet-5.5` |
| `openai`              | `openai_api_key`     | `gpt-5`                       |
| `google`              | `google_api_key`     | `gemini-2.5-pro`              |
| `ollama` (local)      | —                    | `llama3.3`                    |

Backend/provider, MCP status, and settings live in the left sidebar
footer. Model selection, permission posture, and export live in the
composer; usage and the workspace-panel toggle are in the thread header.
Use the ⚙ button in the sidebar for connection setup.
For OpenCode Go, set **Agent → OpenCode** and create a new session; see
the OpenCode backend section below.

Switching provider updates the model to that provider's default and
persists both. Model lists come from each provider (static for
Anthropic, dynamic for OpenRouter/OpenAI/Google/Ollama). Base URLs can
be overridden with `OPENROUTER_BASE_URL`, `OPENAI_BASE_URL`,
`GOOGLE_BASE_URL`, and `OLLAMA_BASE_URL` (useful for gateways and
non-default Ollama hosts). Ollama needs no API key and is priced at
zero because inference is local.

## Usage, search, and sessions

- Click the token counter in the header for a per-session,
  per-provider/model cost breakdown. Costs use list prices and are
  stored with each usage row; unknown models show as unpriced.
- The sidebar search matches message text across all sessions.
- Hover a message to **branch** — it creates a new session with a copy
  of the transcript up to that point (tool results included).
- **MD** and **JSON** in the header export the session into its workdir
  as `jd-harness-<session-id>.md` / `.json`.
- Long sessions compact older turns into a stored running summary as
  they approach the context window; the full transcript stays in SQLite,
  and the summary is extended incrementally rather than recomputed from
  scratch.
- While a turn runs, a live activity panel shows thinking/reasoning,
  tool input previews, statuses, and retries. Completed calls stay visible
  until the turn ends, then aggregate into **one** compact “N tool calls”
  line per turn (not one box per model iteration); expand it to inspect
  inputs and results.
- File-like inline code and relative links in assistant messages are
  clickable and open the file in the **Files** panel, including while the
  response is still streaming.
- The right-hand **Panel** has two tabs:
  - **Files** — browse the active session's workdir and preview code with
    syntax highlighting. Confined to the workdir, hides
    `.git`/`node_modules`, caps previews at 256 KB, handles binaries.
  - **Changes** — `git status` for the workdir (branch, staged/worktree
    files, untracked) plus a colored unified diff per file. Refreshes
    automatically while open and on window focus; handles repos with no
    commits and non-git directories.
  - Both side panels are resizable by dragging their edge; widths and the
    selected right-panel tab persist in localStorage (double-click a handle
    to reset). Toggle the right panel with the panel icon in the thread
    header.

## Permissions

The composer toolbar toggles between **Ask permissions** (default) and
**Auto-approve**:

- `ask` prompts before tools with side effects (bash, writes, edits,
  web fetches); read-only tools run automatically.
- `auto` runs everything without prompting. Explicit `deny` rules always
  win.
- File tools (`read_file`, `write_file`, `edit_file`, `grep`, `glob`) are
  confined to the session workdir; absolute paths and symlinks cannot
  escape it.
- `web_fetch` refuses loopback, private, link-local, and multicast
  addresses (SSRF protection), caps the response body, and validates every
  redirect.
- `bash` receives a filtered environment: secret-looking variables
  (`*_API_KEY`, `*_TOKEN`, `*PASSWORD`, etc.) and shell/library startup
  hooks (`BASH_ENV`, `LD_PRELOAD`, ...) are removed.

The choice persists as `"permissionMode": "ask" | "auto"` in
`config.json`. Per-call “Always allow” decisions still create scoped
rules.

## Settings

The ⚙ button opens a settings modal with three tabs:

- **Connections** — choose the active provider, add/replace/remove
  API keys in the OS keychain, and see which providers are ready.
- **MCP servers** — the full server manager (stdio/HTTP, OAuth,
  status, add/remove/restart).
- **General** — permission posture and its safety notes.

Backend/provider, MCP status, and settings live in the sidebar footer.
The composer holds model selection, permission mode, and export; the
thread header shows the session title, workspace, usage, and panel
toggle. Assistant messages use a readable thread layout rather than
chat bubbles, while user prompts remain visually distinct.

### Subscription logins

Direct reuse of **Claude Pro/Max** login tokens or **ChatGPT/Codex
subscription** credentials by a third-party app is not permitted by
Anthropic/OpenAI and can get accounts restricted. Use an API key
(Anthropic Console, OpenAI, OpenRouter), a local Ollama model, or the
official `claude`/`codex` CLI signed in with your own account. The
settings UI states this explicitly instead of offering an unsupported
OAuth shortcut.

## MCP servers

The harness is an MCP **host** (spec `2026-07-28`, SDK v2 client with
automatic era negotiation, so legacy-handshake servers work too).
Manage servers from the **MCP** button in the header, or in
`config.json`:

```json
{
  "mcpServers": {
    "demo": {
      "command": "node",
      "args": ["/abs/path/to/jd-harness/servers/demo/dist/index.js"]
    },
    "remote": {
      "url": "https://example.com/mcp",
      "auth": "oauth"
    },
    "public": {
      "url": "https://example.com/public-mcp",
      "auth": "none",
      "headers": { "X-Client": "jd-harness" }
    }
  }
}
```

- **stdio** servers (`command`) and **Streamable HTTP** servers (`url`)
  share the same host. HTTP is stateless-first: no session IDs, with
  protocol metadata in `_meta`.
- Server tools surface as `<server>__<tool>` and pass the same permission
  gate as native tools (`ask` by default — side effects are unknown).
  If two server/tool pairs would collide, the second gets a `__2` suffix.
- A bundled demo server lives in `servers/demo` (built by
  `pnpm build:packages`): `echo`, `now`, `confirm` (elicitation), and
  `counter`. Run it over stdio (default) or HTTP:
  `node servers/demo/dist/index.js --http` →
  `http://127.0.0.1:43118/mcp`.
- Third-party stdio servers work, e.g.
  `{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/some/dir"] }`.
- Tool catalogs refresh live when a server reports list changes; when a
  server sends `ttlMs` cache hints, `tools/list` is cached per TTL and
  invalidated on change notifications.

### OAuth for remote servers

With `"auth": "oauth"`, the host runs the authorization-code + PKCE
flow and stores access/refresh tokens in the **OS keychain** (never in
`config.json` or SQLite). Click **Authorize** on the server card; the
system browser opens, and the loopback callback finishes the flow.

- The callback listens on `127.0.0.1:43117` by default.
- Authorization-server discovery validates the published `issuer`
  (RFC 8414) and the callback's `iss` parameter (RFC 9207); mismatches
  are rejected.
- **CIMD** (Client ID Metadata Documents) is used when the authorization
  server advertises support and you provide `clientMetadataUrl` (an
  HTTPS URL with a non-root path). Without it, the SDK falls back to
  dynamic client registration for compatibility with servers that have
  not migrated yet.
- Removing a server deletes its stored OAuth credentials.

### Elicitation (MRTR)

When a tool needs input mid-call, the server returns
`resultType: "input_required"` and the client automatically retries
after the user answers. The harness renders the embedded form (string,
number, boolean, enum, multi-select) or URL prompt in a modal and
attaches the response to the retried call. Legacy servers that push
`elicitation/create` use the same UI.

## OpenCode backend

A session can run against **OpenCode** instead of the native jd-harness
loop. This is the T3 Code–style pattern: jd-harness drives the OpenCode
server that you installed and signed in to; credentials never leave
OpenCode.

Requirements:

- OpenCode 2.0.18+ (`opencode --version`).
- Signed in with your own account. You can use the in-app flow
  (**Settings → Connections → OpenCode → Sign in to OpenCode**) or run
  `opencode auth login` in a terminal and choose OpenCode Go / Console
  (or any provider you are entitled to use).

Setup:

1. Open **Settings → Connections → OpenCode**.
   - If it says “not signed in”, click **Sign in to OpenCode**: the app
     opens the OpenCode device-login page and shows the code to enter.
   - Otherwise click **Refresh OpenCode** and confirm the version,
     “signed in”, and model count.
2. In the left sidebar footer, set **Agent → OpenCode**.
   - If the current session is empty, it switches in place.
   - If it already has messages, jd-harness starts a new OpenCode session
     (the old one stays in the sidebar) so the two backends never mix.
3. The model picker lists the models reported by OpenCode
   (e.g. `opencode-go/qwen4-max`). Changing it switches the active
   OpenCode session's model.
4. Send a prompt. Text, **thinking/reasoning**, tool calls with live
   input previews, permissions, and usage stream into the same chat UI.
   During a turn the chat shows a live activity panel (Thinking, running
   tools, retries); completed calls stay visible until the turn is
   persisted, then collapse into the usual per-turn tool line. The
   transcript is mirrored into SQLite for search, export, and the
   git/file panels.
   Notes:

- The sidebar-footer agent selector reflects the **active session**. The
  Settings agent card and the sidebar-footer selector both switch an
  empty session or start a new session when the current one has
  messages; the Settings card also sets the default for new sessions.
- The **Native providers** section in Settings is only used by Native
  sessions; its **Use** button switches the agent to Native as well.
- If OpenCode is not signed in, the first turn is blocked with a clear
  message; use **Sign in to OpenCode** in Settings (device OAuth: URL +
  code) or the CLI, then refresh.
- **Accounts and stale credentials:** Settings lists the OpenCode
  credentials with their method (`API key` / `oauth`). If an old API key
  is active and no longer works, click **Use** on the OAuth account,
  **Remove** the stale key, then **Restart + clear cache**. That restarts
  the local OpenCode server and reloads models/accounts; you do **not**
  need to delete OpenCode's data directory or sessions. CLI equivalents:
  `opencode auth list`, `opencode auth switch opencode <account>`,
  `opencode auth logout`.
- OpenCode owns its own tools and permission policy. jd-harness forwards
  allow/deny to OpenCode (`once` / `always` / `reject`); the global
  auto-approve mode replies automatically.
- OpenCode credentials and model access are managed by OpenCode. Do not
  put OpenCode tokens in `config.json`.
- The local server binds to `127.0.0.1` on a random port with a generated
  password; no external server URL is supported yet.
- The full architecture, event mapping, and remaining milestones are in
  [`docs/design/agent-backends.md`](docs/design/agent-backends.md).

## Packaging

```sh
pnpm tauri:build                 # deb + AppImage on Linux, dmg on macOS
pnpm tauri:build -- --bundles deb
pnpm tauri:build -- --bundles appimage
```

The build packages the Node core into the app resources with
`pnpm deploy` (`scripts/package-core.mjs`), so the artifact is
self-contained apart from a system Node runtime (`node` on `PATH`, or
the usual Homebrew locations on macOS). Artifacts land in
`apps/desktop/src-tauri/target/release/bundle/`.

Notes:

- Linux `.deb` declares `nodejs` as a dependency; the AppImage is
  larger because it bundles the webview libraries.
- macOS `.dmg` builds require a macOS host; signing/notarization needs
  an Apple developer identity and is not configured yet.
- `better-sqlite3` prebuilds are pruned to the host platform during
  packaging (linuxdeploy fails on foreign musl binaries).

## Troubleshooting

### `Gdk-Message: Error 71 (Protocol error) dispatching to Wayland display.`

WebKitGTK's DMA-BUF renderer can crash on some Wayland + GPU driver
combinations. Use the compat script (same app, renderer disabled):

```sh
pnpm desktop:no-dmabuf
```

Other fallbacks, in order:

```sh
WEBKIT_DISABLE_COMPOSITING_MODE=1 pnpm desktop
GDK_BACKEND=x11 pnpm desktop   # forces XWayland
```

If one of these is required on your machine permanently, export the
variable in your shell profile instead of using the script.

### "Add your API key" keeps appearing / nothing runs

On Linux the shell stores secrets in the Secret Service (GNOME Keyring
or KWallet). Headless or WM-only sessions (Hyprland, Sway, i3) usually
don't run one by default, so saving and reading the key fail.

- Install and start a Secret Service provider, e.g. on Arch:
  `sudo pacman -S gnome-keyring` and start
  `gnome-keyring-daemon --start --components=secrets` with your session.
- KDE users normally have KWallet already running.
- Keychain errors print in the terminal running `pnpm desktop` and are
  also surfaced as UI log events — check there first.

## Planning documents

The full plan — vision, architecture, an MCP primer, the phased roadmap,
enterprise-deployment notes, and the decision log — lives under
`docs/plan/` **when present in a local checkout**. Those files are
**intentionally untracked** (see `.gitignore`): they contain personal and
company-specific strategy and are not meant for any remote. A clean clone
will not have this directory; that is expected. Start at
`docs/plan/README.md` if it exists, otherwise use this README and
`docs/design/`.

## Skills

| Skill ID                 | Use it for                                         |
| ------------------------ | -------------------------------------------------- |
| `agent-core`             | Agent loop, streaming, context, permissions, tools |
| `mcp-client-integration` | The MCP host/client inside the harness             |
| `mcp-server-development` | Writing MCP servers (incl. internal company ones)  |
| `tauri-desktop`          | Tauri 2 shell, IPC, sidecar, platform notes        |
| `release-packaging`      | Versioning, dmg/AppImage/deb builds, distribution  |

## Stack

| Layer         | Choice                                     |
| ------------- | ------------------------------------------ |
| Desktop shell | Tauri 2 (Rust + system webview)            |
| Frontend      | React + Tailwind                           |
| Agent core    | TypeScript, runs as a sidecar process      |
| MCP           | Official TypeScript SDK, spec `2026-07-28` |
| Storage       | SQLite + OS keychain                       |
| Local models  | Ollama / vLLM (optional, Phase 4)          |

## License

Proprietary / internal-only. See [`LICENSE`](LICENSE). No permission is
granted to use, copy, modify, or redistribute the software outside the
copyright holder's organization without prior written permission.
