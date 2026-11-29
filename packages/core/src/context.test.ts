import { describe, expect, it } from "vitest";
import type { Message } from "@jd/contracts";
import {
  buildContextReport,
  estimateTokens,
  estimateToolSchemaMetrics,
  formatContextReport,
  historyTokenCount,
  splitForCompaction,
} from "./context";

function textMessage(id: string, role: "user" | "assistant", text: string): Message {
  return {
    id,
    sessionId: "s1",
    role,
    content: [{ type: "text", text }],
    createdAt: "2026-11-17T00:00:00.000Z",
    usage: null,
  };
}

describe("context compaction planning", () => {
  it("does not compact below the threshold", () => {
    const history = [textMessage("m1", "user", "short")];
    expect(historyTokenCount(history)).toBeLessThan(100);
    expect(splitForCompaction(history, 1_000)).toEqual({
      needed: false,
      head: [],
      tail: history,
    });
  });

  it("keeps a user-text tail and summarizes the head", () => {
    const history: Message[] = [];
    for (let index = 0; index < 20; index += 1) {
      history.push(
        textMessage(
          `m${index}`,
          index % 2 === 0 ? "user" : "assistant",
          `message ${index} ${"x".repeat(200)}`,
        ),
      );
    }
    // A trailing user turn mirrors the engine appending the new message.
    history.push(textMessage("new", "user", "new question"));

    const plan = splitForCompaction(history, 200);
    expect(plan.needed).toBe(true);
    expect(plan.head.length).toBeGreaterThan(0);
    expect(plan.tail.length).toBeGreaterThan(0);
    expect(plan.tail[0]?.role).toBe("user");
    expect(plan.tail[0]?.content[0]).toMatchObject({ type: "text" });
    expect(plan.head.length + plan.tail.length).toBe(history.length);
  });

  it("never starts the tail with an orphaned tool result", () => {
    const history: Message[] = [
      textMessage("m1", "user", "read the file"),
      {
        id: "m2",
        sessionId: "s1",
        role: "assistant",
        content: [{ type: "tool_call", callId: "c1", name: "read_file", input: { path: "a" } }],
        createdAt: "2026-11-17T00:00:01.000Z",
        usage: null,
      },
      {
        id: "m3",
        sessionId: "s1",
        role: "user",
        content: [{ type: "tool_result", callId: "c1", content: "body", isError: false }],
        createdAt: "2026-11-17T00:00:02.000Z",
        usage: null,
      },
      textMessage("m4", "assistant", "done"),
      textMessage("m5", "user", "next"),
    ];

    const plan = splitForCompaction(history, 4);
    expect(plan.needed).toBe(true);
    const first = plan.tail[0];
    expect(first?.role).toBe("user");
    expect(first?.content.some((block) => block.type === "tool_result")).toBe(false);
  });
});

describe("per-request context report", () => {
  it("separates all seven context categories without double-counting", () => {
    const nativeSchema = {
      name: "read_file",
      description: "Read a file from the workspace",
      input_schema: { type: "object", properties: { path: { type: "string" } } },
    };
    const mcpSchema = {
      name: "linear__list_issues",
      description: "List Linear issues for a team",
      input_schema: { type: "object", properties: { team: { type: "string" } } },
    };

    const report = buildContextReport({
      sessionId: "s1",
      step: 2,
      model: "test-model",
      maxContextTokens: 100_000,
      system: "System instructions for jd-harness.",
      tools: [nativeSchema, mcpSchema],
      nativeToolNames: new Set(["read_file"]),
      activeSkills: ["Skill body: check migrations carefully."],
      messages: [
        { role: "user", content: [{ type: "text", text: "Summary of earlier work." }] },
        { role: "user", content: [{ type: "text", text: "Inspect the file." }] },
        {
          role: "assistant",
          content: [{ type: "tool_call", callId: "c1", name: "read_file", input: { path: "a" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", callId: "c1", content: "file body", isError: false }],
        },
      ],
      taskStateMessageCount: 1,
      extraTaskState: ["Goal: keep context bounded."],
    });

    const c = report.categories;
    expect(c.systemInstructions).toEqual({
      tokens: estimateTokens("System instructions for jd-harness."),
      chars: "System instructions for jd-harness.".length,
      count: 1,
    });
    expect(c.nativeSchemas).toEqual({
      ...estimateToolSchemaMetrics(nativeSchema),
      count: 1,
    });
    expect(c.mcpSchemas).toEqual({
      ...estimateToolSchemaMetrics(mcpSchema),
      count: 1,
    });
    expect(c.activeSkills).toEqual({
      tokens: estimateTokens("Skill body: check migrations carefully."),
      chars: "Skill body: check migrations carefully.".length,
      count: 1,
    });
    expect(c.history.count).toBe(2);
    expect(c.history.tokens).toBeGreaterThan(0);
    expect(c.toolResults.count).toBe(1);
    expect(c.toolResults.chars).toBe("file body".length);
    expect(c.retrievedTaskState.count).toBe(2);
    expect(c.retrievedTaskState.tokens).toBeGreaterThan(0);

    expect(report.nativeTools).toEqual(["read_file"]);
    expect(report.mcpTools).toEqual(["linear__list_issues"]);
    expect(report.totalTokens).toBe(
      c.systemInstructions.tokens +
        c.nativeSchemas.tokens +
        c.mcpSchemas.tokens +
        c.activeSkills.tokens +
        c.history.tokens +
        c.toolResults.tokens +
        c.retrievedTaskState.tokens,
    );

    const line = formatContextReport(report);
    expect(line).toContain("[context] step=2");
    expect(line).toContain("native=");
    expect(line).toContain("mcp=");
    expect(line).toContain("tool_results=");
    expect(line).toContain("task_state=");
  });
});
