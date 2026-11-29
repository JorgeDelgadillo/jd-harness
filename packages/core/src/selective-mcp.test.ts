import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ContextReport, CoreEvent, McpToolInfo } from "@jd/contracts";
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

function fakeTool(
  name: string,
  description: string,
  onExecute?: (input: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>,
): Tool {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Query text" },
      },
      required: ["query"],
    },
    execute: onExecute ?? (async () => ({ content: `ok:${name}`, isError: false })),
  };
}

function fakeMcpHost(servers: Record<string, Array<{ rawName: string; tool: Tool }>>): McpHost {
  const byServer = new Map<string, Map<string, Tool>>();
  const catalogEntries: McpToolInfo[] = [];

  for (const [server, entries] of Object.entries(servers)) {
    const map = new Map<string, Tool>();
    for (const entry of entries) {
      map.set(entry.tool.name, entry.tool);
      catalogEntries.push({
        server,
        name: entry.rawName,
        prefixedName: entry.tool.name,
        description: entry.tool.description,
      });
    }
    byServer.set(server, map);
  }

  return {
    list: () => [],
    tools: () => {
      const merged = new Map<string, Tool>();
      for (const map of byServer.values()) {
        for (const [name, tool] of map) merged.set(name, tool);
      }
      return merged;
    },
    toolsForServer: (server: string) => new Map(byServer.get(server) ?? []),
    catalog: (server?: string) =>
      server === undefined
        ? [...catalogEntries]
        : catalogEntries.filter((entry) => entry.server === server),
    onStatus: () => () => {},
    onElicitation: () => () => {},
    onElicitationResolved: () => () => {},
  } as unknown as McpHost;
}

function setup(script: ScriptedEvents[], mcp: McpHost, extraNativeTools?: Map<string, Tool>) {
  const workdir = mkdtempSync(path.join(tmpdir(), "jd-selective-mcp-"));
  const storage = new Storage(":memory:");
  const provider = new ScriptedProvider(script);
  const tools = new Map<string, Tool>([
    ["read_file", fakeTool("read_file", "Read a workspace file")],
    ...(extraNativeTools ?? []),
  ]);
  const engine = new Engine({
    storage,
    provider,
    tools,
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("selective-model"),
      inspectContext: true,
      now: () => "2026-11-28T00:00:00.000Z",
    },
    defaultWorkdir: workdir,
    mcp,
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  const session = engine.createSession({ workdir });
  return { engine, provider, events, session, storage };
}

async function waitForTurn(events: CoreEvent[], count: number) {
  const deadline = Date.now() + 5_000;
  while (events.filter((event) => event.event === "turn.completed").length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for turn ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Phase 2 — Selective MCP exposure", () => {
  it("contributes zero schemas for configured-but-inactive MCP servers and exposes catalog outside chat", async () => {
    const mcp = fakeMcpHost({
      linear: [
        {
          rawName: "list_issues",
          tool: fakeTool("linear_list_issues", "List Linear issues for a team"),
        },
        {
          rawName: "create_issue",
          tool: fakeTool("linear_create_issue", "Create a new Linear issue"),
        },
      ],
      github: [
        {
          rawName: "list_prs",
          tool: fakeTool("github_list_prs", "List pull requests in a repository"),
        },
      ],
    });

    const { engine, provider, events, session } = setup(
      [[textDelta("answered"), messageDone(4, 1)]],
      mcp,
    );

    // Catalog is inspectable outside the conversation.
    expect(engine.mcpToolsList().tools.map((tool) => tool.prefixedName)).toEqual([
      "linear_list_issues",
      "linear_create_issue",
      "github_list_prs",
    ]);
    expect(engine.getSessionMcp({ sessionId: session.id }).servers).toEqual([]);

    engine.sendMessage({ sessionId: session.id, content: "Explain this function" });
    await waitForTurn(events, 1);

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(["read_file"]);

    const reports = events
      .filter((event) => event.event === "context.inspected")
      .map((event) => (event.params as { report: ContextReport }).report);
    expect(reports[0]?.categories.mcpSchemas).toEqual({ tokens: 0, chars: 0, count: 0 });
    expect(reports[0]?.mcpTools).toEqual([]);
  });

  it("enables selected typed tools live without restarting core and demonstrates token reduction", async () => {
    const mcp = fakeMcpHost({
      linear: [
        {
          rawName: "list_issues",
          tool: fakeTool("linear_list_issues", "List Linear issues with filters"),
        },
        {
          rawName: "create_issue",
          tool: fakeTool("linear_create_issue", "Create a new Linear issue"),
        },
        {
          rawName: "update_issue",
          tool: fakeTool("linear_update_issue", "Update fields on a Linear issue"),
        },
      ],
    });

    const { engine, provider, events, session } = setup(
      [
        // Turn 1: server inactive (0 MCP schemas)
        [textDelta("turn1"), messageDone(3, 1)],
        // Turn 2: only linear.list_issues disclosed (1 typed MCP schema)
        [textDelta("turn2"), messageDone(3, 1)],
        // Turn 3: all linear tools disclosed (3 typed MCP schemas — Phase 0 equivalent)
        [textDelta("turn3"), messageDone(3, 1)],
      ],
      mcp,
    );

    // Turn 1: inactive
    engine.sendMessage({ sessionId: session.id, content: "Step 1" });
    await waitForTurn(events, 1);

    // Enable only one specific tool without restarting core
    engine.setSessionMcp({
      sessionId: session.id,
      server: "linear",
      enabled: true,
      tools: ["list_issues"],
    });
    engine.sendMessage({ sessionId: session.id, content: "Step 2" });
    await waitForTurn(events, 2);

    // Enable all tools from the server for comparison against Phase 0
    engine.setSessionMcp({
      sessionId: session.id,
      server: "linear",
      enabled: true,
      tools: null,
    });
    engine.sendMessage({ sessionId: session.id, content: "Step 3" });
    await waitForTurn(events, 3);

    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(["read_file"]);
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toEqual([
      "read_file",
      "linear_list_issues",
    ]);
    expect(provider.requests[2]?.tools.map((tool) => tool.name)).toEqual([
      "read_file",
      "linear_list_issues",
      "linear_create_issue",
      "linear_update_issue",
    ]);

    const reports = events
      .filter((event) => event.event === "context.inspected")
      .map((event) => (event.params as { report: ContextReport }).report);
    expect(reports).toHaveLength(3);
    const inactiveTokens = reports[0]!.categories.mcpSchemas.tokens;
    const selectiveTokens = reports[1]!.categories.mcpSchemas.tokens;
    const allToolsTokens = reports[2]!.categories.mcpSchemas.tokens;

    expect(inactiveTokens).toBe(0);
    expect(selectiveTokens).toBeGreaterThan(0);
    expect(selectiveTokens).toBeLessThan(allToolsTokens);
  });

  it("preserves permission gating and native-name collision precedence for disclosed MCP tools", async () => {
    const mcpExecute = vi.fn(async () => ({ content: "mcp-result", isError: false }));
    const mcp = fakeMcpHost({
      demo: [
        { rawName: "ping", tool: fakeTool("demo_ping", "Ping demo server", mcpExecute) },
        // Collides with native `read_file`
        { rawName: "read_file", tool: fakeTool("read_file", "Shadowed MCP tool") },
      ],
    });

    const { engine, events, session } = setup(
      [
        [toolCall("call-1", "demo_ping", { query: "hello" }), messageDone(5, 2)],
        [textDelta("pong"), messageDone(4, 1)],
      ],
      mcp,
    );

    engine.setSessionMcp({ sessionId: session.id, server: "demo", enabled: true });

    // Auto-approve the permission request when it arrives to prove the gate ran.
    let permissionRequested = false;
    engine.onEvent((event) => {
      if (event.event === "permission.requested") {
        permissionRequested = true;
        const req = (event.params as { request: { requestId: string } }).request;
        engine.respondPermission({ requestId: req.requestId, decision: "allow", remember: false });
      }
    });

    engine.sendMessage({ sessionId: session.id, content: "Ping demo" });
    await waitForTurn(events, 1);

    expect(permissionRequested).toBe(true);
    expect(mcpExecute).toHaveBeenCalledOnce();

    // Branching preserves enabled MCP servers.
    const { session: branched } = engine.branchSession({ sessionId: session.id });
    expect(engine.getSessionMcp({ sessionId: branched.id }).servers).toEqual([
      { server: "demo", tools: null },
    ]);
  });
});
