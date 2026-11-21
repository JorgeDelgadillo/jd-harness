---
name: MCP Server Development
description: Write and maintain MCP servers for jd-harness and internal company systems, following the 2026-07-28 stateless spec
---

# MCP Server Development

For building MCP servers — including company-internal ones (ERP/CRM
lookups, internal dashboards, docs search). Background:
`docs/plan/03-mcp-primer.md` (local, if present). Use official SDKs: TypeScript,
Python, Go, C# (Tier 1); Rust in beta. For Python, prefer FastMCP.

## Spec rules (2026-07-28)

- **Stateless-first**: every request must be self-contained. No
  `initialize` handshake, no `Mcp-Session-Id`. Carry identity in
  `_meta`; state, if needed, is an explicit tool-returned handle that
  the model passes back in arguments.
- **Streamable HTTP**: honor `Mcp-Method`/`Mcp-Name` headers so
  gateways can route without parsing bodies. Any instance behind a
  round-robin balancer must be able to answer any request.
- **Elicitation** works via MRTR: return `resultType: "input_required"`
  with the questions; never assume a held-open stream.
- **Cache hints**: `tools/list` and friends should set `ttlMs` and a
  deterministic order when it helps clients.
- **Avoid deprecated features** in new servers: roots, sampling,
  logging, legacy HTTP+SSE, Dynamic Client Registration.
- Long-running work: use the Tasks extension
  (`io.modelcontextprotocol/tasks`) instead of holding a request open.

## Design rules

- **Least privilege**: the server gets scoped credentials for exactly
  what it exposes (read-only DB user, filtered API token), never
  ambient full access.
- **Servers never see the conversation** — only the arguments of the
  current call. Design tools around that boundary.
- Validate arguments with JSON Schema; return structured, typed errors
  rather than throwing.
- Keep each server focused (one system per server). Composability is
  the point of MCP.

## Internal company servers (Phase 4)

- Deploy inside the company network; auth via the company IdP where
  possible — evaluate Enterprise Managed Authorization (EMA) before
  hand-rolling OAuth per server.
- Gate by data classification: anything sensitive stays internal and
  read-only unless a decision says otherwise (see
  `docs/plan/05-enterprise.md`, local, if present).
- Document every tool: what it exposes, what credentials it needs, who
  owns it.

## Testing & debugging

- Test with the official **MCP Inspector** against a running instance.
- Contract-test each tool: schema validation, happy path, error path,
  elicitation retry path.
