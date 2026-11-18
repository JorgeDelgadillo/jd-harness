/**
 * jd-harness demo MCP server (stdio, spec 2026-07-28 via SDK v2).
 *
 * Run it from the MCP panel with:
 *   command: node
 *   args:    <repo>/servers/demo/dist/index.js
 */
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const server = new McpServer({ name: "jd-demo", version: "0.1.0" });

server.registerTool(
  "echo",
  {
    description: "Echo back the given text. Useful for verifying MCP wiring.",
    inputSchema: z.object({ text: z.string() }),
  },
  async ({ text }) => ({
    content: [{ type: "text", text: `echo: ${text}` }],
  }),
);

server.registerTool(
  "now",
  {
    description: "Return the current host time as an ISO 8601 string.",
    inputSchema: z.object({}),
  },
  async () => ({
    content: [{ type: "text", text: new Date().toISOString() }],
  }),
);

await server.connect(new StdioServerTransport());
