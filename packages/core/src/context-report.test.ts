import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextReport, CoreEvent } from "@jd/contracts";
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
      properties: {
        query: { type: "string", description: "Search query or identifier" },
        limit: { type: "number", description: "Maximum results to return" },
      },
      required: ["query"],
    },
    execute: async () => ({ content: output, isError: false }),
  };
}

function fakeMcpHost(tools: Tool[]): McpHost {
  const catalog = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    tools: () => catalog,
    onStatus: () => () => {},
    onElicitation: () => () => {},
    onElicitationResolved: () => () => {},
  } as unknown as McpHost;
}

async function runNativeTurn(
  script: ScriptedEvents[],
  options?: {
    mcp?: McpHost;
    enableMcpServers?: string[];
    inspectContext?: boolean;
    maxContextTokens?: number;
    seedMessages?: Array<{ role: "user" | "assistant"; text: string }>;
    prompt?: string;
    toolOutput?: string;
  },
) {
  const workdir = mkdtempSync(path.join(tmpdir(), "jd-context-report-"));
  const storage = new Storage(":memory:");
  const provider = new ScriptedProvider(script);
  const engine = new Engine({
    storage,
    provider,
    tools: new Map([
      ["read_file", fakeTool("read_file", "Read a workspace file", options?.toolOutput)],
    ]),
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("report-model"),
      inspectContext: options?.inspectContext ?? true,
      maxContextTokens: options?.maxContextTokens ?? 100_000,
      now: () => "2026-11-28T00:00:00.000Z",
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
  for (const [index, seed] of (options?.seedMessages ?? []).entries()) {
    storage.appendMessage({
      id: `seed-${index}`,
      sessionId: session.id,
      role: seed.role,
      content: [{ type: "text", text: seed.text }],
      createdAt: `2026-11-28T00:00:${String(index).padStart(2, "0")}.000Z`,
      usage: null,
    });
  }

  engine.sendMessage({
    sessionId: session.id,
    content: options?.prompt ?? "Answer without calling any external tool",
  });

  const deadline = Date.now() + 5_000;
  while (!events.some((event) => event.event === "turn.completed")) {
    if (Date.now() > deadline) throw new Error("timed out waiting for turn.completed");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const reports = events
    .filter((event) => event.event === "context.inspected")
    .map((event) => (event.params as { report: ContextReport }).report);

  return { provider, events, reports };
}

describe("Native observable context reporting", () => {
  it("measures the exact request cost of an unused MCP tool", async () => {
    const unusedMcp = fakeMcpHost([
      fakeTool(
        "tracker__search_tickets",
        "Search issue tracker tickets with rich filters and pagination.",
      ),
    ]);

    const baseline = await runNativeTurn([[textDelta("done"), messageDone(3, 1)]]);
    const withUnusedMcp = await runNativeTurn([[textDelta("done"), messageDone(3, 1)]], {
      mcp: unusedMcp,
      enableMcpServers: ["tracker"],
    });

    expect(baseline.reports).toHaveLength(1);
    expect(withUnusedMcp.reports).toHaveLength(1);

    const baseReport = baseline.reports[0]!;
    const mcpReport = withUnusedMcp.reports[0]!;

    expect(baseReport.categories.mcpSchemas).toEqual({ tokens: 0, chars: 0, count: 0 });
    expect(mcpReport.categories.mcpSchemas.count).toBe(1);
    expect(mcpReport.categories.mcpSchemas.tokens).toBeGreaterThan(0);
    expect(mcpReport.mcpTools).toEqual(["tracker__search_tickets"]);
    // Unused MCP tool inflates both mcpSchemas and the tool list in systemInstructions.
    expect(mcpReport.totalTokens).toBeGreaterThan(baseReport.totalTokens);
    expect(mcpReport.totalTokens - baseReport.totalTokens).toBeGreaterThanOrEqual(
      mcpReport.categories.mcpSchemas.tokens,
    );
  });

  it("tracks toolResults separately from history across multi-step turns", async () => {
    const mcp = fakeMcpHost([fakeTool("demo__ping", "Ping an external service")]);
    const { reports, events } = await runNativeTurn(
      [
        [toolCall("call-1", "read_file", { query: "README.md" }), messageDone(5, 2)],
        [textDelta("summary"), messageDone(8, 1)],
      ],
      { mcp, enableMcpServers: ["demo"], toolOutput: "workspace contents for inspection" },
    );

    expect(reports).toHaveLength(2);
    const step1 = reports[0]!;
    const step2 = reports[1]!;

    expect(step1.step).toBe(1);
    expect(step1.categories.toolResults).toEqual({ tokens: 0, chars: 0, count: 0 });
    expect(step1.categories.mcpSchemas.count).toBe(1);

    expect(step2.step).toBe(2);
    expect(step2.categories.toolResults.count).toBe(1);
    expect(step2.categories.toolResults.chars).toBe("workspace contents for inspection".length);
    expect(step2.categories.toolResults.tokens).toBeGreaterThan(0);
    expect(step2.categories.mcpSchemas.tokens).toBe(step1.categories.mcpSchemas.tokens);
    expect(step2.categories.history.tokens).toBeGreaterThan(step1.categories.history.tokens);

    const devLogs = events.filter(
      (event) =>
        event.event === "log" &&
        event.params["level"] === "info" &&
        String(event.params["message"]).startsWith("[context] "),
    );
    expect(devLogs).toHaveLength(2);
  });

  it("attributes compacted rolling summaries to retrievedTaskState", async () => {
    const seedMessages: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (let index = 0; index < 12; index += 1) {
      seedMessages.push({
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Turn ${index} ${"detail ".repeat(35)}`,
      });
    }

    const { reports } = await runNativeTurn(
      [
        // First provider call compacts the head into a rolling summary.
        [textDelta("Compacted task summary: key decisions preserved."), messageDone(10, 4)],
        // Second provider call answers the user prompt using the compacted context.
        [textDelta("Continuing from summary."), messageDone(8, 2)],
      ],
      { maxContextTokens: 300, seedMessages, prompt: "What is next?" },
    );

    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.categories.retrievedTaskState.count).toBe(1);
    expect(report.categories.retrievedTaskState.tokens).toBeGreaterThan(0);
    expect(report.categories.history.count).toBeGreaterThan(0);
  });

  it("emits no inspection events when inspectContext is disabled", async () => {
    const { reports, events } = await runNativeTurn([[textDelta("quiet"), messageDone(2, 1)]], {
      inspectContext: false,
    });

    expect(reports).toEqual([]);
    expect(
      events.filter(
        (event) =>
          event.event === "log" && String(event.params["message"]).startsWith("[context] "),
      ),
    ).toEqual([]);
  });
});
