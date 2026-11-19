/**
 * jd-harness demo MCP server (spec 2026-07-28 via SDK v2).
 *
 * stdio (default):
 *   command: node
 *   args:    <repo>/servers/demo/dist/index.js
 *
 * Streamable HTTP:
 *   node <repo>/servers/demo/dist/index.js --http
 *   URL: http://127.0.0.1:43118/mcp (override with PORT)
 *
 * Tools: echo, now, confirm (MRTR elicitation), and counter (mutates
 * state, so the permission gate has something to ask about).
 */
import { createServer as createHttpServer } from "node:http";
import {
  acceptedContent,
  createMcpHandler,
  inputRequired,
  inputResponse,
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import * as z from "zod/v4";

let counter = 0;

function createServer(): McpServer {
  const server = new McpServer(
    { name: "jd-demo", version: "0.1.0" },
    { cacheHints: { "tools/list": { ttlMs: 60_000, cacheScope: "public" } } },
  );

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

  server.registerTool(
    "confirm",
    {
      description: "Ask the user to confirm something before reporting it.",
      inputSchema: z.object({ question: z.string().optional() }),
    },
    async ({ question }, ctx): Promise<CallToolResult | InputRequiredResult> => {
      const view = inputResponse(ctx.mcpReq.inputResponses, "confirm");
      if (view.kind === "elicit" && view.action !== "accept") {
        return { content: [{ type: "text", text: `Confirmation ${view.action}.` }] };
      }

      const accepted = acceptedContent(
        ctx.mcpReq.inputResponses,
        "confirm",
        z.object({ confirm: z.boolean() }),
      );
      if (accepted === undefined) {
        return inputRequired({
          inputRequests: {
            confirm: inputRequired.elicit({
              message: question ?? "Do you want to continue?",
              requestedSchema: {
                type: "object",
                properties: {
                  confirm: { type: "boolean", title: "Yes, continue", default: true },
                },
                required: ["confirm"],
              },
            }),
          },
        });
      }

      return {
        content: [
          {
            type: "text",
            text: accepted.confirm ? "Confirmed by the user." : "The user did not confirm.",
          },
        ],
      };
    },
  );

  server.registerTool(
    "counter",
    {
      description: "Increment a server-side counter and return its value.",
      inputSchema: z.object({}),
    },
    async () => {
      counter += 1;
      return { content: [{ type: "text", text: `counter: ${counter}` }] };
    },
  );

  return server;
}

async function runStdio(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

async function runHttp(): Promise<void> {
  const port = Number(process.env["PORT"] ?? 43118);
  const handler = createMcpHandler(createServer);
  const nodeHandler = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();

  const http = createHttpServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    void nodeHandler(
      req as unknown as Parameters<typeof nodeHandler>[0],
      res as unknown as Parameters<typeof nodeHandler>[1],
    );
  });
  http.listen(port, "127.0.0.1", () => {
    console.error(`[demo] Streamable HTTP listening on http://127.0.0.1:${port}/mcp`);
  });

  const shutdown = () => {
    void handler.close().finally(() => {
      http.close(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv.includes("--http")) {
  await runHttp();
} else {
  await runStdio();
}
