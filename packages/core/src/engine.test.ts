import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  CoreEvent,
  Message,
  ModelInfo,
  PermissionRequest,
  SessionUsage,
  ToolCallInfo,
} from "@jd/contracts";
import {
  ScriptedProvider,
  messageDone,
  sleepEvent,
  textDelta,
  toolCall,
  type ProviderEvent,
  type ScriptedEvents,
} from "@jd/providers";
import { Storage } from "@jd/storage";
import { Engine, defaultEngineConfig } from "./engine";
import { createNativeTools } from "./tools";
import { MemorySecrets } from "./types";

interface Harness {
  engine: Engine;
  events: CoreEvent[];
  storage: Storage;
  provider: ScriptedProvider;
  workdir: string;
}

function setup(script: ScriptedEvents[], workdir?: string): Harness {
  const dir = workdir ?? mkdtempSync(path.join(tmpdir(), "jd-engine-"));
  const storage = new Storage(":memory:");
  const provider = new ScriptedProvider(script);
  const secrets = new MemorySecrets([["anthropic_api_key", "test-key"]]);
  const engine = new Engine({
    storage,
    provider,
    tools: createNativeTools(),
    secrets,
    config: {
      ...defaultEngineConfig("test-model"),
      now: () => "2026-11-17T00:00:00.000Z",
    },
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  return { engine, events, storage, provider, workdir: dir };
}

async function waitFor(
  events: CoreEvent[],
  predicate: (event: CoreEvent) => boolean,
  label = "event",
): Promise<CoreEvent> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const found = events.find(predicate);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const as = <T>(event: CoreEvent): T => event.params as T;

describe("engine golden paths", () => {
  it("streams text, runs an allowed tool, and persists the full trace", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "jd-engine-"));
    writeFileSync(path.join(workdir, "notes.txt"), "hello world");

    const { engine, events, storage, provider } = setup([
      [toolCall("c1", "read_file", { path: "notes.txt" }), messageDone(10, 5)],
      [textDelta("The file says: hello world"), messageDone(5, 7)],
    ]);

    const session = engine.createSession({ workdir });
    engine.sendMessage({ sessionId: session.id, content: "read notes.txt" });
    await waitFor(events, (e) => e.event === "turn.completed");

    // Event trace: user message, deltas, tool states, final assistant text.
    const names = events.map((e) => e.event);
    expect(names.indexOf("turn.started")).toBeLessThan(names.indexOf("turn.completed"));
    expect(events.filter((e) => e.event === "message.delta")).toHaveLength(1);
    expect(events.filter((e) => e.event === "message.completed")).toHaveLength(3);

    const calls = events
      .filter((e) => e.event === "toolcall.updated")
      .map((e) => as<{ call: ToolCallInfo }>(e).call);
    expect(calls.map((c) => c.state)).toEqual(["pending", "running", "done"]);
    expect(calls[2]?.result).toContain("hello world");

    // Storage: user → assistant(tool_call) → user(tool_result) → assistant(text).
    const messages = storage.listMessages(session.id);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[1]?.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    const toolResult = messages[2]?.content[0];
    expect(toolResult?.type).toBe("tool_result");
    expect(toolResult?.type === "tool_result" && toolResult.content).toContain("hello world");

    // The second provider request carries the tool_result back to the model.
    const secondRequest = provider.requests[1];
    expect(secondRequest).toBeDefined();
    const lastMessage = secondRequest?.messages[secondRequest.messages.length - 1];
    expect(lastMessage?.content.some((b) => b.type === "tool_result")).toBe(true);

    // Usage accumulates per session and is reported to the UI.
    const usageEvents = events.filter((e) => e.event === "usage.updated");
    const lastUsage = as<{ usage: SessionUsage }>(usageEvents[usageEvents.length - 1] as CoreEvent).usage;
    expect(lastUsage).toEqual({ inputTokens: 15, outputTokens: 12, turns: 2 });

    // The session got a title from the first user message.
    expect(storage.getSession(session.id)?.title).toBe("read notes.txt");
  });

  it("asks for permission, allows, remembers the decision", async () => {
    const { engine, events, storage } = setup([
      [toolCall("c1", "bash", { command: "echo hi" }), messageDone(10, 5)],
      [textDelta("done"), messageDone(5, 5)],
      [toolCall("c2", "bash", { command: "echo hi" }), messageDone(3, 3)],
      [textDelta("again"), messageDone(3, 3)],
    ]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "run echo" });

    const requested = await waitFor(events, (e) => e.event === "permission.requested");
    const request = as<{ request: PermissionRequest }>(requested).request;
    engine.respondPermission({ requestId: request.requestId, decision: "allow", remember: true });
    await waitFor(events, (e) => e.event === "turn.completed");

    const doneCalls = events
      .filter((e) => e.event === "toolcall.updated")
      .map((e) => as<{ call: ToolCallInfo }>(e).call)
      .filter((c) => c.state === "done");
    expect(doneCalls).toHaveLength(1);
    expect(doneCalls[0]?.result).toContain("hi");

    // "Remember" persisted a project rule.
    const rules = storage.listRules();
    expect(rules.some((r) => r.tool === "bash" && r.pattern === "echo hi" && r.effect === "allow")).toBe(true);

    // Second turn with the same command: no permission prompt this time.
    events.length = 0;
    engine.sendMessage({ sessionId: session.id, content: "run it again" });
    await waitFor(events, (e) => e.event === "turn.completed");
    expect(events.filter((e) => e.event === "permission.requested")).toHaveLength(0);
    const secondCalls = events
      .filter((e) => e.event === "toolcall.updated")
      .map((e) => as<{ call: ToolCallInfo }>(e).call)
      .filter((c) => c.state === "done");
    expect(secondCalls).toHaveLength(1);
  });

  it("denied tool calls surface as errors and the turn continues", async () => {
    const { engine, events, storage } = setup([
      [toolCall("c1", "bash", { command: "rm -rf /important" }), messageDone(2, 2)],
      [textDelta("understood"), messageDone(2, 2)],
    ]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "delete stuff" });

    const requested = await waitFor(events, (e) => e.event === "permission.requested");
    const request = as<{ request: PermissionRequest }>(requested).request;
    engine.respondPermission({ requestId: request.requestId, decision: "deny", remember: false });
    await waitFor(events, (e) => e.event === "turn.completed");

    const denied = events
      .filter((e) => e.event === "toolcall.updated")
      .map((e) => as<{ call: ToolCallInfo }>(e).call)
      .find((c) => c.state === "denied");
    expect(denied).toBeDefined();

    const messages: Message[] = storage.listMessages(session.id);
    const toolResult = messages[2]?.content[0];
    expect(toolResult?.type === "tool_result" && toolResult.isError).toBe(true);

    // The model saw the denial and still produced its final text.
    const finalText = messages[3]?.content[0];
    expect(finalText?.type === "text" && finalText.text).toBe("understood");
  });

  it("aborts a streaming turn and keeps the engine usable", async () => {
    const { engine, events } = setup([
      [textDelta("star"), sleepEvent(30_000), messageDone(1, 1)],
      [textDelta("after restart"), messageDone(1, 1)],
    ]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "long task" });
    await waitFor(events, (e) => e.event === "message.delta");

    engine.abortTurn({ sessionId: session.id });
    await waitFor(events, (e) => e.event === "turn.aborted");
    expect(events.some((e) => e.event === "turn.completed")).toBe(false);

    // The turn slot was released: a new send works immediately.
    events.length = 0;
    engine.sendMessage({ sessionId: session.id, content: "try again" });
    await waitFor(events, (e) => e.event === "turn.completed");
    expect(events.filter((e) => e.event === "message.delta")).toHaveLength(1);
  });

  it("reports a missing secret instead of failing silently", async () => {    const storage = new Storage(":memory:");
    const provider = new ScriptedProvider([[textDelta("never"), messageDone(1, 1)]]);
    const engine = new Engine({
      storage,
      provider,
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("test-model"),
    });
    const events: CoreEvent[] = [];
    engine.onEvent((e) => events.push(e));

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "hi" });
    await waitFor(events, (e) => e.event === "turn.completed");

    expect(events.some((e) => e.event === "secrets.missing")).toBe(true);
    expect(events.some((e) => e.event === "log" && as<{ level: string }>(e).level === "error")).toBe(true);
    // The failed turn did not leave a stuck slot.
    expect(() => engine.sendMessage({ sessionId: session.id, content: "retry" })).not.toThrow();
  });

  it("updates the model and notifies the persistence hook", () => {
    const storage = new Storage(":memory:");
    const changes: string[] = [];
    const engine = new Engine({
      storage,
      provider: new ScriptedProvider([]),
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("old-model"),
      onModelChange: (model) => changes.push(model),
    });

    expect(engine.getConfig().model).toBe("old-model");
    expect(engine.setModel({ model: "  new-model  " })).toEqual({ ok: true, model: "new-model" });
    expect(engine.getConfig().model).toBe("new-model");
    expect(changes).toEqual(["new-model"]);
    expect(() => engine.setModel({ model: "   " })).toThrow(/must not be empty/);
  });

  it("lists models when the provider supports it and survives failures", async () => {
    const storage = new Storage(":memory:");
    const modelInfo: ModelInfo = {
      id: "test/model",
      name: "Test Model",
      contextLength: 1000,
      inputPricePerMTok: 1,
      outputPricePerMTok: 2,
    };
    const engine = new Engine({
      storage,
      provider: {
        name: "with-list",
        async *stream(): AsyncIterable<ProviderEvent> {},
        async listModels(): Promise<ModelInfo[]> {
          return [modelInfo];
        },
      },
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("test/model"),
    });
    expect(await engine.listModels()).toEqual({ models: [modelInfo] });

    const broken = new Engine({
      storage,
      provider: {
        name: "broken-list",
        async *stream(): AsyncIterable<ProviderEvent> {},
        async listModels(): Promise<ModelInfo[]> {
          throw new Error("network down");
        },
      },
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("x"),
    });
    expect(await broken.listModels()).toEqual({ models: [] });
  });
});

/** A throwaway directory for tests that do not touch the filesystem. */
function freshWorkdir(): string {
  return mkdtempSync(path.join(tmpdir(), "jd-engine-"));
}
