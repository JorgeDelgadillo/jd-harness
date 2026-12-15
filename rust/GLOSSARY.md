# Domain Glossary — jd-harness Rust Migration

Maps original TypeScript domain terms to their canonical Rust names so every ported crate uses consistent identifiers and wire serialization (`#[serde(rename_all = "camelCase")]`).

| Domain Term (TS)    | Meaning                                                                 | Rust Name (Type / Module)     | Notes                                                           |
| ------------------- | ----------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------- |
| `PermissionEffect`  | Tool permission decision: `"allow" \| "ask" \| "deny"`                  | `PermissionEffect` (`enum`)   | Serializes as lowercase string                                  |
| `PermissionRule`    | Global or project-scoped rule matching a tool + optional pattern        | `PermissionRule` (`struct`)   | `createdAt` serialized as camelCase                             |
| `PermissionEngine`  | Evaluates rules in order (last match wins, explicit `deny` always wins) | `PermissionEngine` (`struct`) | Prepends `DEFAULT_RULES` before user rules                      |
| `buildRememberRule` | Converts a user approval/denial into a persistent project-scoped rule   | `build_remember_rule` (`fn`)  | Command for `bash`, path for file tools, origin for `web_fetch` |
| `Role`              | Conversation message author: `"user" \| "assistant"`                    | `Role` (`enum`)               | Wire format lowercase                                           |
| `ContentBlock`      | Tagged union of `TextBlock`, `ToolCallBlock`, `ToolResultBlock`         | `ContentBlock` (`enum`)       | `#[serde(tag = "type")]`                                        |
| `Message`           | Single persisted turn message with blocks and optional `Usage`          | `Message` (`struct`)          | Stored in SQLite `messages` table                               |
| `Project`           | Workspace folder grouping explicit sessions (`D-030`)                   | `Project` (`struct`)          | Owns `rootPath` and sessions                                    |
| `Session`           | Conversation thread bound to a project, provider, model, and backend    | `Session` (`struct`)          | Stored in SQLite `sessions` table                               |
| `ContextReport`     | Token budget breakdown by context category                              | `ContextReport` (`struct`)    | Produced by `packages/core/src/context.ts`                      |
| `AgentBackend`      | Execution engine: `"native" \| "opencode"`                              | `AgentBackend` (`enum`)       | Selected per session                                            |
| `McpServerConfig`   | Stdio or Streamable HTTP MCP server configuration                       | `McpServerConfig` (`enum`)    | Tagged by `transport`                                           |
| `SkillInfo`         | Lazy-loaded skill metadata from `.agents/skills/`                       | `SkillInfo` (`struct`)        | Discovered by `packages/core/src/skills.ts`                     |
| `TaskState`         | Continuity task tracking state                                          | `TaskState` (`struct`)        | Used by `continuity.ts` and `btw.ts`                            |
