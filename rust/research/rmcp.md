# Crate Research: `rmcp` (MCP Client & Server)

Replaces: `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, `@modelcontextprotocol/node`, `zod` (for MCP schemas).

## Primary Sources

- Official repository: `https://github.com/modelcontextprotocol/rust-sdk`
- Crate docs: `https://docs.rs/rmcp`

## Key Capabilities & Feature Flags

- `server` + `macros`: Server handler trait + `#[tool]` / `#[prompt]` proc-macros.
- `client`: Async MCP client over `tokio`.
- `schemars`: JSON Schema generation from Rust structs (replaces `zod` schemas in `servers/demo`).
- `transport-io`: Server-side stdio transport (`rmcp::transport::stdio()`).
- `transport-child-process`: Client-side stdio transport (`TokioChildProcess`) to spawn local MCP server binaries.
- `transport-streamable-http-client-reqwest`: Remote Streamable HTTP client transport (supports stateless servers via `allow_stateless: true`).
- `transport-streamable-http-server`: Streamable HTTP server transport (integrates with `axum`/`tower`).

## Semantic Traps & Gaps

1. **Era negotiation (`D-016`)**: `@jd/mcp` negotiates between older SSE and 2026-07-28 Streamable HTTP. Verify `rmcp` version supports 2026-07-28 protocol revision headers and fallback behavior.
2. **OAuth loopback + MRTR elicitation (`D-017`)**: `packages/mcp/src/oauth.ts` runs a local loopback HTTP listener (`axum` or `tokio::net::TcpListener`) and stores tokens in OS keychain. This stays custom in `jd-mcp` alongside `rmcp` auth hooks.
3. **Validation error text (`zod` -> `serde` + `schemars`)**: Error messages on malformed tool arguments will differ in wording; match error code/status semantics per ADR-004.
