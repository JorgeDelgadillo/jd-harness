# Changelog

All notable changes to jd-harness are documented here.
Generated from Conventional Commits.

## v0.7.0 (2026-12-17)

### Features

- migrate jd-harness core to pure Rust embedded in Tauri 2 (#13) (`92396a6`)

## v0.6.1 (2026-11-30)

### Fixes

- **packaging:** self-contained bundled Node, AppImage env sanitization, and installer smoke tests (#11) (`2875c56`)

## v0.6.0 (2026-11-30)

### Features

- **hardening:** per-session operational metrics and critical E2E flows (Phase 6) (#9) (`ccef7d4`)
- **btw:** isolated Native BTW side conversations and explicit handoff (Phase 5) (#8) (`3cc9f60`)
- **core:** structured task state and selective artifact retrieval (Phase 4) (#7) (`f50af68`)
- **skills:** lazy workspace skill registry and per-session activation (Phase 3) (#6) (`d03c1bc`)
- **mcp:** selective per-session MCP server and tool exposure (Phase 2) (#5) (`e02f0a1`)

### Other Changes

- **skills:** move repository skills to agent-agnostic .agents/skills (`95503a2`)

## v0.2.0 (2026-11-29)

### Features

- **core:** observable per-request Native context reporting (Phase 1) (#2) (`aeb8f46`)
- **ui:** scope chats by active project (`51d61b0`)
- **ui:** add project creation dialog (`8ba2c09`)
- **core:** add project commands (`0315a6a`)
- **storage:** add project aggregates (`f3f8782`)
- **ui:** implement thread workspace redesign (`bb3a0c4`)
- **ui:** live file links, auto-refreshing changes, and a growing composer (`953949a`)
- **core:** retry transient provider failures (`26269a4`)
- **opencode:** stream reasoning and live tool activity (`30dc780`)
- **opencode:** manage accounts and clear server cache (`29c106d`)
- **opencode:** add in-app device login and login-required UX (`d8ab745`)
- **ui:** add OpenCode agent/model controls and settings (`86ae355`)
- **opencode:** add an OpenCode agent backend (`30f56e1`)
- **ui:** add a multi-tab right panel with git changes (`75f2338`)
- **ui:** make the side panels resizable (`e6e4b10`)
- **ui:** aggregate tool calls per turn and add a file panel (`720bc56`)
- **ui:** move controls to a bottom bar and add settings (`1b129bf`)
- **permissions:** add a persistent auto-approve mode (`d9f7dbe`)
- complete Phase 2 daily-driver features (`72e1a79`)
- **mcp:** add Streamable HTTP, OAuth 2.1, and MRTR elicitation (`d4446a4`)
- **mcp:** add MCP host with stdio clients, tool bridging, and server panel (`4592326`)
- **ui:** render Markdown and add a provider-backed model picker (`a15be00`)
- **providers:** add OpenRouter support with config-based provider selection (`a87b295`)
- **tauri:** add Rust shell with sidecar lifecycle and keychain bridge (`3927292`)
- **ui:** add desktop frontend (React 19 + Tailwind 4 over Tauri IPC) (`06ecd41`)
- **core:** add agent engine with permission gating and native tools (`67ebaf6`)
- **providers:** add LLM provider interface, Anthropic adapter, scripted fake (`b13ef6c`)
- **storage:** add SQLite persistence with versioned migrations (`622a17c`)
- **contracts:** add domain and protocol contract types (`a05cac4`)

### Fixes

- **ui:** clear turn state and guard async activation on project changes (`f6e8d1a`)
- **core:** abort active turns on project deletion and reject empty projectId (`ce023f3`)
- **mcp:** avoid ambiguous prefixed tool names (`0619d2e`)
- **core:** filter the environment passed to bash (`d61bd82`)
- **security:** confine tools and harden the desktop shell (`bd9baeb`)
- **opencode:** surface the real execution error (`e2409f7`)
- **opencode:** surface turn failures in the chat (`4590311`)
- **ui:** make agent selection per session and clarify native providers (`f685673`)
- **shell:** prefer the dev core and stop OpenCode children (`44f7d29`)
- **shell:** start the core with a sensible default workdir (`23679b5`)
- **ui:** keep provider options in the frontend (`2ea32cd`)
- **build:** keep the Tauri core resource directory in the repo (`88cb37b`)
- **ui:** choose the provider from the API key modal (`05864bc`)
- **ui:** dedupe created sessions and restore usage on open (`0a429fd`)
- **tauri:** enable keyring platform stores (keyring 3 defaults to none) (`c04d80f`)
- **tauri:** resolve core entry from the crate dir, not the process cwd (`9c8a308`)
- **tauri:** add app icons required by generate_context (`d7479a2`)

### Refactoring

- **core:** centralize native LLM providers in PROVIDER_REGISTRY (`5a75161`)
- **core:** introduce TurnRunner registry and extract NativeRunner (`b461208`)
- **ui:** split SettingsModal into focused section components (`5815b9a`)
- **core:** extract workspace, OpenCode runner, and command dispatch (`7a39c3a`)

### Documentation

- **architecture:** describe project-scoped workspaces (`1e413cd`)
- **readme:** refresh overview and add UI screenshots (`46aba49`)
- record full Tauri WebDriver e2e as pending (`aa2a26c`)
- **readme:** list format, build, and core smoke commands (`1d53795`)
- **readme:** align the project status line (`9a7954f`)
- **repo:** reflect the implemented project and conditional plan docs (`721fd35`)
- update OpenCode backend implementation status (`f9a5414`)
- design the external agent backend architecture (`9f9d131`)
- **repo:** mark phase 1 complete (`453659a`)
- **repo:** update README for phase 1 status (`86a0fc1`)
- **repo:** bootstrap plan, guidelines, and agent skills (`ffe3597`)

### Other Changes

- **core:** cover extracted workspace helpers directly (`21ad882`)
- **core:** cover the globToRegExp helper (`c75aa48`)
- **providers:** cover the OpenAI adapter directly (`6992a62`)
- **repo:** adopt the proprietary internal-only license (`be9a420`)
- add Rust URL validation and a stdio core smoke (`9c1af68`)
- **ui:** cover streaming activity and reducer state (`8cbe5e4`)
- install keyring build dependencies for cargo check (`bc7a829`)
- apply Prettier across the repository (`d166381`)
- **repo:** add CI, Prettier, and version checks (`7130cda`)
- **repo:** add desktop:no-dmabuf script and Wayland troubleshooting notes (`8113aac`)
- **deps:** pin phase 1 dependency lockfile (`05d9c69`)
- **repo:** add pnpm workspace and shared TypeScript tooling (`2ac6771`)

## v0.1.0 (2026-11-20)

### Features

- Initial walking skeleton: TypeScript core engine, SQLite persistence, native tools, permission gating, multi-provider support, MCP host (stdio + Streamable HTTP/OAuth/MRTR), optional OpenCode backend, and Tauri 2 + React desktop GUI.
