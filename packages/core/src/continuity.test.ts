import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextReport, CoreEvent } from "@jd/contracts";
import {
  ScriptedProvider,
  errorEvent,
  messageDone,
  textDelta,
  toolCall,
  type ScriptedEvents,
} from "@jd/providers";
import { Storage } from "@jd/storage";
import { Engine, defaultEngineConfig } from "./engine";
import { MemorySecrets, type Tool } from "./types";

function makeEngine(options: {
  dbPath: string;
  workdir: string;
  script: ScriptedEvents[];
  maxContextTokens?: number;
  toolResultCap?: number;
  toolOutput?: string;
}) {
  const storage = new Storage(options.dbPath);
  const provider = new ScriptedProvider(options.script);
  const tools = new Map<string, Tool>([
    [
      "read_file",
      {
        name: "read_file",
        description: "Read a workspace file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        execute: async () => ({ content: options.toolOutput ?? "ok", isError: false }),
      },
    ],
  ]);
  const engine = new Engine({
    storage,
    provider,
    tools,
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("continuity-model"),
      inspectContext: true,
      maxContextTokens: options.maxContextTokens ?? 100_000,
      toolResultCap: options.toolResultCap ?? 120,
      now: () => "2026-11-29T00:00:00.000Z",
    },
    defaultWorkdir: options.workdir,
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  return { engine, provider, events, storage };
}

async function waitForTurn(events: CoreEvent[], count: number) {
  const deadline = Date.now() + 5_000;
  while (events.filter((event) => event.event === "turn.completed").length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for turn ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Phase 4 — Continuity and artifacts", () => {
  it("restores structured task state and rolling summary across restart without replaying full transcript", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-continuity-restart-"));
    const dbPath = path.join(dir, "db.sqlite");

    // First process lifecycle: seed long history, persist structured task state, and compact.
    const first = makeEngine({
      dbPath,
      workdir: dir,
      maxContextTokens: 450,
      script: [
        // Summarization call during compaction
        [textDelta("Earlier turns set up the SQLite v9 schema."), messageDone(10, 4)],
        // Turn 1 answer
        [textDelta("Ready for restart."), messageDone(8, 2)],
      ],
    });
    const session = first.engine.createSession({ workdir: dir });
    for (let index = 0; index < 14; index += 1) {
      first.storage.appendMessage({
        id: `m-${index}`,
        sessionId: session.id,
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `Historical turn ${index}: ${"context ".repeat(24)}` }],
        createdAt: `2026-11-29T00:00:${String(index).padStart(2, "0")}.000Z`,
        usage: null,
      });
    }
    first.engine.setTaskState({
      sessionId: session.id,
      taskState: {
        goals: ["Ship Phase 4 continuity and artifacts"],
        constraints: ["Never rewrite lossless transcript"],
        decisions: ["Use SQLite v9 tables"],
        relevantFiles: ["packages/core/src/continuity.ts"],
        checks: ["pnpm test"],
        openErrors: ["none"],
        nextSteps: ["Verify restart resume"],
      },
    });
    first.engine.sendMessage({ sessionId: session.id, content: "Checkpoint before restart" });
    await waitForTurn(first.events, 1);
    const totalStoredBeforeRestart = first.storage.listMessages(session.id).length;
    first.storage.close();

    // Second process lifecycle (simulated app restart): reopen same DB.
    const resumed = makeEngine({
      dbPath,
      workdir: dir,
      maxContextTokens: 450,
      script: [
        // If head grew slightly, compaction extends summary; otherwise answers directly.
        [textDelta("Extended summary with checkpoint."), messageDone(8, 3)],
        [textDelta("Resumed cleanly."), messageDone(6, 2)],
      ],
    });

    expect(resumed.engine.getTaskState({ sessionId: session.id }).taskState).toMatchObject({
      goals: ["Ship Phase 4 continuity and artifacts"],
      relevantFiles: ["packages/core/src/continuity.ts"],
    });

    resumed.engine.sendMessage({ sessionId: session.id, content: "Continue after restart" });
    await waitForTurn(resumed.events, 1);

    const answerRequest = resumed.provider.requests.at(-1)!;
    expect(answerRequest.system).toContain("## Structured task state");
    expect(answerRequest.system).toContain("Ship Phase 4 continuity and artifacts");
    expect(answerRequest.system).toContain("packages/core/src/continuity.ts");
    // Compacted request has far fewer messages than the lossless on-disk transcript.
    expect(answerRequest.messages.length).toBeLessThan(totalStoredBeforeRestart);
    expect(resumed.storage.listMessages(session.id).length).toBe(totalStoredBeforeRestart + 2);

    const reports = resumed.events
      .filter((event) => event.event === "context.inspected")
      .map((event) => (event.params as { report: ContextReport }).report);
    const lastReport = reports.at(-1)!;
    expect(lastReport.categories.retrievedTaskState.count).toBeGreaterThanOrEqual(2);
    expect(lastReport.categories.retrievedTaskState.tokens).toBeGreaterThan(0);

    resumed.storage.close();
  });

  it("persists large tool output as an artifact and allows selective retrieval without reinserting the full output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-continuity-artifact-"));
    const dbPath = path.join(dir, "db.sqlite");
    const filler = Array.from({ length: 40 }, (_, i) => `line-${i + 1}: routine log output`).join(
      "\n",
    );
    const largeOutput = `${filler}\nERROR_CODE_42: database locked at step 41\nline-42: tail`;

    // Two-step scripted turn: step 1 triggers large tool output, step 2 inspects it selectively.
    const { engine, provider, events, storage } = makeEngine({
      dbPath,
      workdir: dir,
      toolResultCap: 120,
      toolOutput: largeOutput,
      script: [
        [toolCall("c1", "read_file", { path: "big.log" }), messageDone(4, 2)],
        [textDelta("Initial preview received."), messageDone(5, 2)],
      ],
    });
    const session = engine.createSession({ workdir: dir });

    engine.sendMessage({ sessionId: session.id, content: "Check big.log" });
    await waitForTurn(events, 1);

    // Step 1 did not expose read_artifact because no artifacts existed yet.
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(["read_file"]);
    // Step 2 exposed read_artifact after the large output created an artifact.
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toContain("read_artifact");

    const artifacts = engine.listArtifacts({ sessionId: session.id }).artifacts;
    expect(artifacts).toHaveLength(1);
    const artifact = artifacts[0]!;
    expect(artifact.totalChars).toBe(largeOutput.length);
    expect(artifact.totalLines).toBe(42);

    const step2ToolResult = provider.requests[1]?.messages.at(-1)?.content[0];
    expect(step2ToolResult).toMatchObject({ type: "tool_result", callId: "c1" });
    if (step2ToolResult?.type === "tool_result") {
      expect(step2ToolResult.content).toContain(`artifact id=${artifact.id}`);
      expect(step2ToolResult.content).not.toContain("ERROR_CODE_42");
    }

    // Selective retrieval via core command returns only the matching line.
    const slice = engine.readArtifact({
      sessionId: session.id,
      artifactId: artifact.id,
      query: "ERROR_CODE_42",
      limit: 200,
    });
    expect(slice.content).toBe("L41: ERROR_CODE_42: database locked at step 41");
    expect(slice.content.length).toBeLessThan(largeOutput.length);

    // Cross-session isolation: another session cannot read this session's artifact.
    const otherSession = engine.createSession({ workdir: dir });
    expect(() =>
      engine.readArtifact({ sessionId: otherSession.id, artifactId: artifact.id }),
    ).toThrow(/no artifact/i);

    // Model-driven selective retrieval via read_artifact tool (auto-allowed, no permission prompt).
    const followup = makeEngine({
      dbPath,
      workdir: dir,
      toolResultCap: 300,
      script: [
        [
          toolCall("c2", "read_artifact", {
            artifact_id: artifact.id,
            query: "ERROR_CODE_42",
            limit: 200,
          }),
          messageDone(5, 2),
        ],
        [textDelta("Found ERROR_CODE_42 on line 41."), messageDone(6, 2)],
      ],
    });
    followup.engine.sendMessage({ sessionId: session.id, content: "Find the error code" });
    await waitForTurn(followup.events, 1);

    const modelSliceResult = followup.provider.requests[1]?.messages.at(-1)?.content[0];
    expect(modelSliceResult).toMatchObject({ type: "tool_result", callId: "c2", isError: false });
    if (modelSliceResult?.type === "tool_result") {
      expect(modelSliceResult.content).toContain("L41: ERROR_CODE_42: database locked at step 41");
      expect(modelSliceResult.content).not.toContain("line-1: routine log output");
    }

    storage.close();
    followup.storage.close();
  });

  it("keeps a synthetic long session bounded and falls back safely when compaction fails", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-continuity-fallback-"));
    const dbPath = path.join(dir, "db.sqlite");

    const { engine, provider, events, storage } = makeEngine({
      dbPath,
      workdir: dir,
      maxContextTokens: 350,
      script: [
        // Summarization call fails with a non-retryable provider error
        [errorEvent("Summarizer unavailable")],
        // Engine falls back to trimming history and still completes the turn
        [textDelta("Answered via safe fallback."), messageDone(6, 2)],
      ],
    });
    const session = engine.createSession({ workdir: dir });
    for (let index = 0; index < 20; index += 1) {
      storage.appendMessage({
        id: `long-${index}`,
        sessionId: session.id,
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `Long turn ${index}: ${"payload ".repeat(25)}` }],
        createdAt: `2026-11-29T00:01:${String(index).padStart(2, "0")}.000Z`,
        usage: null,
      });
    }
    engine.setTaskState({
      sessionId: session.id,
      taskState: { goals: ["Stay within context budget on compaction failure"] },
    });

    engine.sendMessage({ sessionId: session.id, content: "Still working?" });
    await waitForTurn(events, 1);

    const warnLogs = events.filter(
      (event) =>
        event.event === "log" &&
        event.params["level"] === "warn" &&
        String(event.params["message"]).includes("Context compaction failed"),
    );
    expect(warnLogs).toHaveLength(1);

    const finalRequest = provider.requests.at(-1)!;
    expect(finalRequest.messages.length).toBeLessThan(20);
    expect(finalRequest.system).toContain("Stay within context budget on compaction failure");
    // Lossless transcript on disk still retains every message.
    expect(storage.listMessages(session.id).length).toBe(22);

    storage.close();
  });
});
