import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CoreEvent } from "@jd/contracts";
import type { McpHost } from "@jd/mcp";
import {
  ScriptedProvider,
  messageDone,
  textDelta,
  toolCall,
  type ScriptedEvents,
} from "@jd/providers";
import { Storage } from "@jd/storage";
import { Engine, defaultEngineConfig } from "./engine";
import { MemorySecrets, type Tool } from "./types";

function fakeTool(name: string, description: string, output = "ok"): Tool {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    execute: async () => ({ content: output, isError: false }),
  };
}

function fakeMcpHost(tools: Tool[]): McpHost {
  const catalog = new Map(tools.map((tool) => [tool.name, tool]));
  // Request assembly reads the catalog; construction subscribes to host events.
  return {
    tools: () => catalog,
    onStatus: () => () => {},
    onElicitation: () => () => {},
    onElicitationResolved: () => () => {},
  } as unknown as McpHost;
}

async function runTurn(
  script: ScriptedEvents[],
  options?: { mcp?: McpHost; enableMcpServers?: string[]; output?: string },
) {
  const workdir = mkdtempSync(path.join(tmpdir(), "jd-request-baseline-"));
  const storage = new Storage(":memory:");
  const provider = new ScriptedProvider(script);
  const engine = new Engine({
    storage,
    provider,
    tools: new Map([
      ["read_file", fakeTool("read_file", "Read a workspace file", options?.output)],
    ]),
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("baseline-model"),
      toolResultCap: 40,
      now: () => "2026-11-20T00:00:00.000Z",
    },
    defaultWorkdir: workdir,
    ...(options?.mcp === undefined ? {} : { mcp: options.mcp }),
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  const session = engine.createSession({ workdir });
  for (const server of options?.enableMcpServers ?? []) {
    engine.setSessionMcp({ sessionId: session.id, server, enabled: true });
  }
  engine.sendMessage({ sessionId: session.id, content: "Inspect the current request" });

  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.event === "turn.completed")) {
    if (Date.now() > deadline) throw new Error("timed out waiting for turn.completed");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return { provider, workdir };
}

describe("Native provider request baseline", () => {
  it("includes native schemas and only session-enabled MCP schemas in the initial request", async () => {
    const mcp = fakeMcpHost([fakeTool("demo__lookup", "Look up an external record")]);
    const { provider, workdir } = await runTurn([[textDelta("done"), messageDone(3, 1)]], {
      mcp,
      enableMcpServers: ["demo"],
    });

    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0];
    expect(request).toBeDefined();
    expect(request?.model).toBe("baseline-model");
    expect(request?.maxTokens).toBe(8_192);
    expect(request?.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "Inspect the current request" }],
      },
    ]);
    expect(request?.tools).toEqual([
      {
        name: "read_file",
        description: "Read a workspace file",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
      {
        name: "demo__lookup",
        description: "Look up an external record",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    ]);
    expect(request?.system).toContain(`Workspace directory: ${workdir}`);
    expect(request?.system).toContain("Available tools: read_file, demo__lookup.");
  });

  it("repeats tool schemas and truncates tool output on the next model step", async () => {
    const output = "x".repeat(120);
    const { provider } = await runTurn(
      [
        [toolCall("call-1", "read_file", { query: "large" }), messageDone(5, 2)],
        [textDelta("done"), messageDone(8, 1)],
      ],
      { output },
    );

    expect(provider.requests).toHaveLength(2);
    const first = provider.requests[0];
    const second = provider.requests[1];
    expect(second?.tools.map((tool) => tool.name)).toEqual([
      ...(first?.tools.map((tool) => tool.name) ?? []),
      "read_artifact",
    ]);

    const lastMessage = second?.messages.at(-1);
    const result = lastMessage?.content[0];
    expect(result).toMatchObject({
      type: "tool_result",
      callId: "call-1",
      isError: false,
    });
    if (result?.type === "tool_result") {
      expect(result.content).toContain(`${"x".repeat(40)}\n…[truncated 80 chars]`);
      expect(result.content).toContain("total_chars=120");
    }
  });
});
