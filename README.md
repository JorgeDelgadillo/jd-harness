# jd-harness

A personal AI harness with a native desktop GUI for macOS and Linux — built for individual engineering workflows and designed to deploy cleanly inside a company.

![jd-harness desktop workspace showing project-scoped sessions, streaming chat with tool calls, and the Files code preview panel](docs/screenshots/workspace-files.png)

> **Status:** Active development. Phases 1–3 are implemented alongside OpenCode, Codex, Claude Code, Google Antigravity and project-scoped workspaces. See [Troubleshooting](#troubleshooting) for Linux Wayland/WebKitGTK notes.

## What is jd-harness?

An AI harness is the layer around an LLM that turns it into a controllable, observable agent: the agent loop, tools, permissions, persistent sessions, and the UI to inspect and steer it. `jd-harness` follows a hybrid architecture:

- **Minimal, self-owned core** — Agent loop, streaming, incremental context compaction, permission-gated native tools (`read_file`, `write_file`, `edit_file`, `grep`, `glob`, `bash`, `web_fetch`), and SQLite persistence. Small enough to fully understand and own.
- **MCP for everything else** — GitHub, databases, browsers, and internal company systems integrate as [Model Context Protocol](https://modelcontextprotocol.io) servers (spec `2026-07-28`) over stdio or Streamable HTTP instead of bespoke adapters.
- **Agent backends** — Choose the built-in **Native** loop (Anthropic, OpenRouter, OpenAI, Google, Ollama), your local **OpenCode** server, **Codex**, **Claude Code**, or **Google Antigravity** in the sidebar.
- **Desktop-first workspace** — Built with Tauri 2 (Rust + native webview) and React, featuring project-scoped sessions, clickable inline file links, a syntax-highlighted **Files** browser, and a live **Changes** git diff panel.

Inspired by [T3 Code](https://github.com/pingdotgg/t3code) and [OpenChamber](https://github.com/openchamber/openchamber).

---

## Interface Tour

### Live Git Changes & Diff Review

Inspect `git status` (branch, staged, unstaged, and untracked files) and colored unified diffs side by side with the conversation thread. Both side panels are resizable by dragging their edge (double-click to reset).

![Workspace Changes panel showing staged and unstaged git diffs alongside the conversation](docs/screenshots/workspace-changes.png)

### Connections, Backends & MCP Servers

| Agent Backends & Native Providers                                                                                                              | MCP Server Manager                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| ![Settings Connections modal showing Native and OpenCode backends plus OS keychain provider status](docs/screenshots/settings-connections.png) | ![Settings MCP servers modal showing connected HTTP and stdio servers with tool counts](docs/screenshots/settings-mcp.png) |
| Switch between **Native** and **OpenCode** backends, manage OpenCode OAuth accounts, and store provider API keys securely in the OS keychain.  | Connect local **stdio** and remote **Streamable HTTP** MCP servers with OAuth + PKCE and interactive elicitation forms.    |

---

## Quick Start

### Prerequisites

- **Rust** `>= 1.88` (`cargo`, `rustfmt`, `clippy`) and [Tauri 2 prerequisites](https://tauri.app/start/prerequisites/) (on Linux, `libwebkit2gtk-4.1-dev` and related WebKitGTK packages)
- **Node.js** `>= 22` and **pnpm** `>= 12` (for building the React/Vite desktop frontend and running TypeScript tests)

### Install & Run

```sh
pnpm install      # install frontend & workspace dependencies
pnpm desktop      # launch the Tauri desktop app with the embedded Rust core
```

> On Linux Wayland setups where WebKitGTK's DMA-BUF renderer crashes, run `pnpm desktop:no-dmabuf` instead (see [Troubleshooting](#troubleshooting)).

### Common Scripts

| Command                                                                            | Purpose                                                                     |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `pnpm desktop`                                                                     | Launch the Tauri 2 desktop app with the embedded pure-Rust `jd-core` engine |
| `pnpm desktop:no-dmabuf`                                                           | Run the desktop app with `WEBKIT_DISABLE_DMABUF_RENDERER=1`                 |
| `pnpm desktop:node`                                                                | Launch the desktop app using the legacy Node sidecar (`JD_USE_NODE_CORE=1`) |
| `pnpm dev`                                                                         | Run the React/Vite frontend only (`http://localhost:1420`)                  |
| `pnpm build`                                                                       | Build all TypeScript packages and the desktop frontend                      |
| `pnpm test`                                                                        | Run Vitest unit & integration suites across TypeScript packages and UI      |
| `pnpm typecheck`                                                                   | Run strict `tsc` typechecking across all TypeScript packages                |
| `pnpm smoke:core`                                                                  | Exercise the core protocol over JSON Lines stdio                            |
| `cargo test --manifest-path rust/workspace/Cargo.toml --workspace`                 | Run unit & integration tests across all 8 Rust core crates                  |
| `cargo run --manifest-path rust/workspace/Cargo.toml --bin jd-xtask -- smoke-core` | Run the Rust end-to-end stdio smoke check against `jd-core`                 |
| `pnpm format`                                                                      | Format the workspace with Prettier                                          |

> **Testing note:** Full Tauri WebDriver E2E is pending. CI covers component/state tests, Rust core workspace `fmt`/`clippy`/`test`/`smoke-core`, Tauri shell `fmt`/`clippy`/`test`, real core stdio smoke tests, and TypeScript engine integration tests.

---

## Workspace Features

- **Projects & Scoped Sessions** — Group sessions by project workdir from the sidebar project switcher; create or switch projects without losing thread history.
- **Search, Branch & Export** — Full-text search across all persisted sessions in the sidebar. Hover any message to **branch** a new session up to that point (including tool results). Export sessions to Markdown or JSON (`jd-harness-<session-id>.md` / `.json`) from the composer bar.
- **Incremental Context Compaction** — Long sessions compact older turns into a stored running summary as they approach the context window while keeping the full transcript in SQLite.
- **Live Tool Activity** — While a turn runs, an activity panel displays thinking/reasoning, live tool input previews, status, and retries. Completed calls collapse into one compact `N tool calls` line per turn that expands on click.
- **Workspace Side Panels** — Click any file path or relative link in assistant messages (even while streaming) to open it in the right-hand panel:
  - **Files** — Confined to the session workdir, syntax-highlighted previews (capped at 256 KB, hides `.git`/`node_modules`, handles binaries).
  - **Changes** — Live `git status` and colored unified diffs per file; auto-refreshes while open and on window focus.
- **Usage & Cost Breakdown** — Click the token counter in the thread header for a per-session and per-provider/model token and cost breakdown (list prices stored per turn; local/unknown models show as unpriced).

---

## Providers & Agent Backends

On first launch, `jd-harness` prompts for your provider API key and stores it in the **OS keychain** (macOS Keychain / Linux Secret Service) — never in `config.json` or SQLite.

### Native Providers

The embedded Rust core uses `~/.jd-harness/` on Linux and macOS. Set `JD_HOME` to choose another profile directory.

On first launch without `jd-harness.db`, the core imports a SQLite snapshot of the Node profile, including committed WAL changes, and copies `config.json` if missing. The default Node directories are `~/.local/share/jd-harness/` on Linux and `~/Library/Application Support/jd-harness/` on macOS. With `JD_HOME`, the importer looks for `db.sqlite` in that directory only.

The original database stays in place. Once both databases exist, Rust uses `jd-harness.db` and Node uses `db.sqlite`. Their histories do not sync. To inspect an older Node profile separately when Rust already has data, stop the app and launch with `JD_HOME` pointing at the old directory. This creates a separate Rust snapshot there if one does not exist. Both runtimes share configuration when using the same directory.

Select providers from the sidebar footer, **Settings → Connections**, or `~/.jd-harness/config.json`:

```json
{ "provider": "openrouter", "model": "anthropic/claude-sonnet-5.5" }
```

| Provider              | Keychain Secret      | Default Model                 | Base URL Override     |
| --------------------- | -------------------- | ----------------------------- | --------------------- |
| `anthropic` (default) | `anthropic_api_key`  | `claude-sonnet-5-5`           | —                     |
| `openrouter`          | `openrouter_api_key` | `anthropic/claude-sonnet-5.5` | `OPENROUTER_BASE_URL` |
| `openai`              | `openai_api_key`     | `gpt-5`                       | `OPENAI_BASE_URL`     |
| `google`              | `google_api_key`     | `gemini-2.5-pro`              | `GOOGLE_BASE_URL`     |
| `ollama` (local)      | — (no key needed)    | `llama3.3`                    | `OLLAMA_BASE_URL`     |

Model lists are loaded dynamically for OpenRouter, OpenAI, Google, and Ollama (static for Anthropic). Ollama inference is local and priced at zero.

> **Subscription logins:** Direct reuse of Claude Pro/Max or ChatGPT/Codex subscription credentials by third-party apps is not permitted by Anthropic/OpenAI and can result in account restrictions. Use an API key, a local Ollama model, or an official CLI signed in with your own account.

### Codex, Claude Code and Google Antigravity

Use the default Rust desktop core and install the official CLI for each agent you want to use. Each CLI manages its own account, tools and conversation history.

| Agent                                                          | Sign in from a terminal | Check the account    | Optional executable override |
| -------------------------------------------------------------- | ----------------------- | -------------------- | ---------------------------- |
| [Codex](https://developers.openai.com/codex/cli/)              | `codex login`           | `codex login status` | `JD_CODEX_BIN`               |
| [Claude Code](https://code.claude.com/docs/en/overview)        | `claude auth login`     | `claude auth status` | `JD_CLAUDE_BIN`              |
| [Google Antigravity](https://antigravity.google/docs/cli/acp/) | `agy login`             | `agy login --status` | `JD_AGY_BIN`                 |

1. In **Settings → Connections**, click **Refresh** for the agent. Check its version and connection status. If the desktop cannot find the executable, set the corresponding environment variable to its absolute path before starting the app.
2. Select **Codex**, **Claude Code** or **Google Antigravity** in the sidebar. This sets the default for new chats. Switching agents in a chat with messages opens a fresh chat in the same project.
3. Pick a model in the composer or leave **CLI default** selected. The choice applies to this chat. Reopening it resumes the CLI conversation using its saved ID.

The CLI runs in the project directory. Codex starts with workspace write access and on-request approvals. Claude Code and Antigravity use their CLI permissions. Requests forwarded to jd-harness offer **Allow once** and **Deny**. The Native auto-approval setting does not apply. **Abort** stops the local agent process. SQLite keeps a copy of the chat text and reported usage. Keep the CLI's local history to resume conversations.

Antigravity uses a separate `agy acp` process for each turn. If the status differs from an open terminal, check `agy --version`, `agy login --status` and `agy models` in a new terminal. Check that the version matches **Settings → Connections** and that the desktop can access the same system keyring. After signing in, click **Refresh**.

### OpenCode Backend

Sessions can run against your local **OpenCode** server (`2.0.18+`) instead of the native loop. Credentials and model entitlements stay inside OpenCode; transcripts are mirrored into SQLite for search, export, and the Files/Changes panels.

1. Open **Settings → Connections → OpenCode** (click the ⚙ icon in the sidebar footer).
2. Click **Sign in to OpenCode** (device OAuth flow) or run `opencode auth login` in a terminal, then click **Refresh OpenCode** to verify version, sign-in state, and available models.
3. In the sidebar footer, set **Agent → OpenCode**. Empty sessions switch in place; sessions with existing messages start a fresh OpenCode session so backends never mix.
4. Pick any OpenCode model (for example `opencode-go/qwen4-max`) in the composer model picker.

**Managing stale credentials:** Settings lists OpenCode credentials by method (`API key` / `oauth`). If an old API key fails, activate the OAuth account, remove the stale key, and click **Restart + clear cache** (CLI equivalents: `opencode auth list`, `opencode auth switch`, `opencode auth logout`).

The local OpenCode server binds to `127.0.0.1` on a random port with a generated password. See [`docs/design/agent-backends.md`](docs/design/agent-backends.md) for the full architecture and event mapping.

---

## Security & Permissions

Toggle permission posture in the composer bar or **Settings → General** (persisted as `"permissionMode": "ask" | "auto"` in `config.json`):

- **`ask` (default)** — Read-only tools run automatically; tools with side effects (`bash`, writes, edits, `web_fetch`, and MCP tools) prompt for approval. Per-call **Always allow** creates scoped rules.
- **`auto`** — Approves tool calls without prompting. Explicit `deny` rules always take precedence.
- **Workdir confinement** — File tools (`read_file`, `write_file`, `edit_file`, `grep`, `glob`) cannot escape the active session workdir via absolute paths or symlinks.
- **SSRF protection** — `web_fetch` blocks loopback, private, link-local, and multicast addresses, caps response size, and validates redirects.
- **Sanitized shell environment** — `bash` strips secret-like variables (`*_API_KEY`, `*_TOKEN`, `*PASSWORD`, etc.) and startup hooks (`BASH_ENV`, `LD_PRELOAD`, …).

---

## MCP Servers

`jd-harness` is an MCP **host** supporting spec `2026-07-28`. Manage servers in **Settings → MCP servers** or `config.json`:

```json
{
  "mcpServers": {
    "demo": {
      "command": "node",
      "args": ["/abs/path/to/jd-harness/servers/demo/dist/index.js"]
    },
    "remote": {
      "url": "https://example.com/mcp",
      "auth": "oauth",
      "clientMetadataUrl": "https://example.com/jd-harness-client.json"
    },
    "public": {
      "url": "https://example.com/public-mcp",
      "auth": "none",
      "headers": { "X-Client": "jd-harness" }
    }
  }
}
```

- **Transports** — Local stdio and Streamable HTTP share the permission gate. The Rust host reads JSON and SSE responses. Restart a server to refresh its tool list. Rust exposes tools as `mcp__<server>__<tool>`.
- **Desktop OAuth** — Configure an HTTPS protected resource and an HTTPS Client ID Metadata Document (`clientMetadataUrl`) with the redirect URI `http://127.0.0.1:43117/callback`. Choose **Authorize**, then **Open the authorization page**. The Rust client uses PKCE, checks the issuer in discovery and the callback, and stores tokens in the OS keychain. The server must support CIMD and return `iss`. Reauthorize after switching from Node. Standalone Rust stdio has no desktop keychain.
- **Elicitation (MRTR)** — Mid-call `input_required` responses (and legacy `elicitation/create` requests) render native form or URL prompts and automatically retry the tool call with the user's answer.
- **Bundled demo server** — `servers/demo` (built by `pnpm build:packages`) provides `echo`, `now`, `confirm` (elicitation), and `counter` over stdio or HTTP (`node servers/demo/dist/index.js --http` → `http://127.0.0.1:43118/mcp`).

---

## Architecture & Repository Layout

### Stack

| Layer             | Technology                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| Desktop shell     | Tauri 2 (Rust + system webview, embeds `jd-core` directly in-process)                                  |
| Frontend          | React 19 + Tailwind CSS 4 (experimental pure-Rust Leptos 0.7 WASM prototype in `rust/desktop-ui/`)     |
| Agent core        | Pure-Rust engine (`rust/workspace/crates/jd-core`, embeddable crate + standalone JSON Lines binary)    |
| External backends | OpenCode HTTP/SSE (`jd-opencode`), Codex, Claude Code and Antigravity stdio (`jd-core/src/engine/cli`) |
| MCP host          | Pure-Rust MCP host (`rust/workspace/crates/jd-mcp`, spec `2026-07-28`, stdio + Streamable HTTP)        |
| Persistence       | Bundled SQLite (`rusqlite`, 11 schema migrations) + OS keychain (`keyring`)                            |

### Repository Layout

| Path                            | Purpose                                                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop/`                 | React + Tailwind frontend and Tauri 2 Rust shell (`src-tauri/`, embeds `jd-core`)                                                              |
| `rust/workspace/`               | Pure-Rust backend workspace: `jd-contracts`, `jd-storage`, `jd-providers`, `jd-mcp`, `jd-opencode`, `jd-core`, `jd-mcp-demo`, `jd-xtask`       |
| `rust/desktop-ui/`              | Experimental pure-Rust Leptos 0.7 (WASM) desktop UI prototype                                                                                  |
| `packages/`                     | Original TypeScript reference packages (`contracts`, `core`, `providers`, `opencode`, `mcp`, `storage`); still usable via `JD_USE_NODE_CORE=1` |
| `servers/demo/`                 | Reference TypeScript MCP server (`echo`, `now`, `confirm`, `counter`); Rust port lives in `rust/workspace/crates/jd-mcp-demo`                  |
| `docs/design/`                  | Public architecture and integration design notes                                                                                               |
| `docs/screenshots/`             | Application screenshots used in documentation                                                                                                  |
| `docs/DEVELOPMENT.md`           | Engineering standards: style, testing, and security                                                                                            |
| `AGENTS.md` / `CONTRIBUTING.md` | Agent working guide and contribution workflow                                                                                                  |
| `.agents/skills/`               | Task-specific skills (`agent-core`, `mcp-client-integration`, `mcp-server-development`, `tauri-desktop`, `release-packaging`, `rust-anything`) |

> **Local planning docs:** `docs/plan/` is intentionally git-ignored and absent from clean clones. Use this README and `docs/design/` as the public reference.

---

## Packaging

```sh
pnpm tauri:build                  # .deb + AppImage on Linux, .dmg on macOS
pnpm tauri:build -- --bundles deb
pnpm tauri:build -- --bundles appimage
```

Packaging compiles the Rust `jd-core` engine directly into the `jd-harness` native binary with bundled SQLite (`rusqlite`) — no bundled Node.js runtime or `better-sqlite3` prebuilds are required at runtime. Artifacts are written to `apps/desktop/src-tauri/target/release/bundle/`.

- Linux `.deb` and `.AppImage` ship self-contained with the embedded Rust core (no `nodejs` runtime dependency).
- macOS `.dmg` builds require a macOS host (code signing/notarization is configured via optional GitHub Release secrets).

---

## Troubleshooting

<details>
<summary><strong>Linux Wayland:</strong> <code>Gdk-Message: Error 71 (Protocol error) dispatching to Wayland display.</code></summary>

WebKitGTK's DMA-BUF renderer can crash on certain Wayland + GPU driver combinations. Use the compatibility script:

```sh
pnpm desktop:no-dmabuf
```

Additional fallbacks, in order:

```sh
WEBKIT_DISABLE_COMPOSITING_MODE=1 pnpm desktop
GDK_BACKEND=x11 pnpm desktop   # forces XWayland
```

Export the working variable in your shell profile if your machine needs it permanently.

</details>

<details>
<summary><strong>Linux Keychain:</strong> "Add your API key" keeps appearing or secrets fail to save</summary>

On Linux, secrets are stored in the Secret Service (GNOME Keyring or KWallet). Minimal WM sessions (Hyprland, Sway, i3) often do not start one automatically:

- Install and start a Secret Service daemon (e.g., on Arch: `sudo pacman -S gnome-keyring`, then run `gnome-keyring-daemon --start --components=secrets` with your session).
- KDE Plasma sessions typically run KWallet by default.
- Keychain errors are logged in the `pnpm desktop` terminal and surfaced in UI error banners.

</details>

---

## License

Proprietary / internal-only. See [`LICENSE`](LICENSE). No permission is granted to use, copy, modify, or redistribute the software outside the copyright holder's organization without prior written permission.
