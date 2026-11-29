---
name: MCP Client Integration
description: Implement the MCP host/client inside jd-harness — transports, tool merging, permissions, MRTR elicitation, and OAuth token handling
---

# MCP Client Integration

jd-harness is an MCP **Host**: it spawns clients (one per server) and
bridges server tools into the agent loop. Background reading:
`docs/plan/03-mcp-primer.md` (local, if present). Target spec: **`2026-07-28`**.

## Transports

- **stdio** (local servers): spawn the configured command, speak
  JSON-RPC over stdin/stdout. Ship this first (Phase 3a).
- **Streamable HTTP** (remote servers): every request is a POST carrying
  `Mcp-Method` and `Mcp-Name` headers, with protocol version and client
  info in `_meta`. No session IDs — the spec is stateless-first.

Do not implement the legacy HTTP+SSE transport or the old
`initialize`/`initialized` handshake. Optional upfront discovery is
`server/discover`; otherwise treat the first real request as discovery.

## Tool merging

- Prefix MCP tools with the server name to avoid collisions:
  `<server>__<tool>`; keep a mapping table so results route back to the
  right client.
- Merge MCP schemas with native tools before each turn; re-merge when a
  `toolsListChanged` subscription notification arrives.
- Honor list cache hints (`ttlMs`, `cacheScope`); refetch only when the
  TTL expires or the server invalidates.
- MCP tool executions pass through the **same permission gate** as
  native tools, with `ask` as the default for anything with side
  effects.

## MRTR elicitation

When a tool call returns `resultType: "input_required"`:

1. Surface the embedded requests in the UI (they are questions for the
   user — never answer them on the user's behalf without asking).
2. Retry the original call with `inputResponses` attached.
3. Cap retries (a server asking in a loop is a bug — surface it).

## Auth & secrets

- Remote servers use OAuth 2.1. Validate the authorization server `iss`
  (RFC 9207) before redeeming codes; bind client credentials to the
  issuing server.
- Use Client ID Metadata Documents (CIMD) for client registration;
  Dynamic Client Registration is deprecated — do not build on it.
- Access/refresh tokens live in the OS keychain, never in config files
  or SQLite.

## Config shape

```jsonc
{
  "mcpServers": {
    "github": { "url": "https://…/mcp", "auth": "oauth" },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"],
    },
  },
}
```

## Testing

Spawn a local stdio reference server (from `@modelcontextprotocol/sdk`)
in tests; cover: tool listing/prefixing, `input_required` retry,
permission `ask`, and crash/spawn-failure handling.
