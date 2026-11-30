import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextReport, CoreEvent, CoreEventMap } from "@jd/contracts";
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
import { createNativeTools } from "./tools";
import { MemorySecrets } from "./types";

function makeEngine(options: {
  dbPath: string;
  workdir: string;
  script: ScriptedEvents[];
  maxContextTokens?: number;
  toolResultCap?: number;
}) {
  const storage = new Storage(options.dbPath);
  const provider = new ScriptedProvider(options.script);
  const engine = new Engine({
    storage,
    provider,
    tools: createNativeTools(),
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("hardening-model"),
      permissionMode: "ask",
      inspectContext: true,
      maxContextTokens: options.maxContextTokens ?? 1_200,
      toolResultCap: options.toolResultCap ?? 120,
      now: () => "2026-11-29T00:00:00.000Z",
    },
    defaultWorkdir: options.workdir,
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  return { engine, provider, events, storage };
}

async function waitForEventCount(events: CoreEvent[], name: string, count: number) {
  const deadline = Date.now() + 5_000;
  while (events.filter((event) => event.event === name).length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${name} #${count}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Phase 6 — Daily-driver hardening", () => {
  it("tracks per-session tokens, turns, retries, permissions, aborts, compactions across restart while keeping context bounded", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-hardening-"));
    const dbPath = path.join(dir, "db.sqlite");
    writeFileSync(path.join(dir, "big.log"), `${"log line ".repeat(60)}\nEND_OF_BIG_LOG`, "utf8");

    const first = makeEngine({
      dbPath,
      workdir: dir,
      maxContextTokens: 650,
      toolResultCap: 100,
      script: [
        // Turn 1: transient rate limit (retry #1) -> succeeds with bash call (denied by user) -> final answer
        [errorEvent("429 rate limit exceeded")],
        [toolCall("c-deny", "bash", { command: "echo denied" }), messageDone(40, 10)],
        [textDelta("Understood, skipped bash."), messageDone(35, 8)],
        // Turn 2: bash call -> user aborts mid-permission
        [toolCall("c-abort", "bash", { command: "echo aborted" }), messageDone(30, 6)],
        // Turn 3: read_file on large file -> persists artifact -> final answer
        [toolCall("c-big", "read_file", { path: "big.log" }), messageDone(50, 12)],
        [textDelta("Stored big.log as an artifact."), messageDone(45, 10)],
        // Turn 4 (after seeding long history to trigger compaction):
        //   summarizer call -> compaction #1
        [textDelta("Compacted summary of earlier daily-driver steps."), messageDone(25, 10)],
        //   main answer
        [textDelta("Completed task cleanly."), messageDone(40, 12)],
      ],
    });

    const session = first.engine.createSession({ workdir: dir, title: "Daily driver task" });
    first.engine.setTaskState({
      sessionId: session.id,
      taskState: { goals: ["Complete hardening flow cleanly"] },
    });

    // Turn 1: retry + permission prompt + denial
    first.engine.sendMessage({ sessionId: session.id, content: "Try running bash" });
    await waitForEventCount(first.events, "permission.requested", 1);
    const perm1 = (
      first.events.find((e) => e.event === "permission.requested")!
        .params as CoreEventMap["permission.requested"]
    ).request;
    first.engine.respondPermission({
      requestId: perm1.requestId,
      decision: "deny",
      remember: false,
    });
    await waitForEventCount(first.events, "turn.completed", 1);

    // Turn 2: permission prompt + abort mid-turn
    first.engine.sendMessage({ sessionId: session.id, content: "Run another command" });
    await waitForEventCount(first.events, "permission.requested", 2);
    first.engine.abortTurn({ sessionId: session.id });
    await waitForEventCount(first.events, "turn.aborted", 1);

    // Turn 3: large read_file output creates artifact without crashing after abort
    first.engine.sendMessage({ sessionId: session.id, content: "Read big.log" });
    await waitForEventCount(first.events, "turn.completed", 2);
    expect(first.engine.listArtifacts({ sessionId: session.id }).artifacts).toHaveLength(1);

    // Seed enough messages to trigger compaction on Turn 4
    for (let i = 0; i < 10; i += 1) {
      first.storage.appendMessage({
        id: `seed-${i}`,
        sessionId: session.id,
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `Synthetic step ${i}: ${"work ".repeat(45)}` }],
        createdAt: `2026-11-29T00:01:${String(i).padStart(2, "0")}.000Z`,
        usage: null,
      });
    }

    // Turn 4: compaction + bounded context
    first.engine.sendMessage({ sessionId: session.id, content: "Finish task" });
    await waitForEventCount(first.events, "turn.completed", 3);

    const reports = first.events
      .filter((e) => e.event === "context.inspected")
      .map((e) => (e.params as CoreEventMap["context.inspected"]).report as ContextReport);
    const lastReport = reports.at(-1);
    expect(lastReport).toBeDefined();
    expect(lastReport!.categories.history.tokens).toBeLessThanOrEqual(650);

    const metricsBeforeRestart = first.engine.getSessionMetrics({ sessionId: session.id }).metrics;
    expect(metricsBeforeRestart.retries).toBe(1);
    expect(metricsBeforeRestart.permissionPrompts).toBe(2);
    expect(metricsBeforeRestart.permissionDenials).toBe(1);
    expect(metricsBeforeRestart.aborts).toBe(1);
    expect(metricsBeforeRestart.compactions).toBeGreaterThanOrEqual(1);
    expect(metricsBeforeRestart.manualInterventions).toBe(3); // 2 permission prompts + 1 abort
    expect(metricsBeforeRestart.turns).toBe(7); // 7 provider messageDone calls
    expect(metricsBeforeRestart.inputTokens).toBe(265);
    expect(metricsBeforeRestart.outputTokens).toBe(68);
    first.storage.close();

    // Simulated restart: metrics, task state, and artifacts all survive intact
    const second = makeEngine({ dbPath, workdir: dir, script: [] });
    const metricsAfterRestart = second.engine.getSessionMetrics({ sessionId: session.id }).metrics;
    expect(metricsAfterRestart).toEqual(metricsBeforeRestart);
    expect(second.engine.getTaskState({ sessionId: session.id }).taskState?.goals).toEqual([
      "Complete hardening flow cleanly",
    ]);
    expect(second.engine.listArtifacts({ sessionId: session.id }).artifacts).toHaveLength(1);
    second.storage.close();
  });
});
