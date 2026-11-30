import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CoreEvent, CoreEventMap } from "@jd/contracts";
import type { McpHost } from "@jd/mcp";
import {
  ScriptedProvider,
  messageDone,
  textDelta,
  toolCall,
  type ScriptedEvents,
} from "@jd/providers";
import { Storage } from "@jd/storage";
import { parseBtwCommand } from "./btw";
import { Engine, defaultEngineConfig } from "./engine";
import { createNativeTools } from "./tools";
import { MemorySecrets, type Tool } from "./types";

function makeFakeMcp(server: string, toolName: string): McpHost {
  const prefixed = `${server}__${toolName}`;
  const tool: Tool = {
    name: prefixed,
    description: `MCP ${toolName}`,
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ content: "mcp-ok", isError: false }),
  };
  return {
    tools: () => new Map([[prefixed, tool]]),
    toolsForServer: (name: string) => (name === server ? new Map([[prefixed, tool]]) : new Map()),
    catalog: (name?: string) =>
      !name || name === server
        ? [{ server, name: toolName, prefixedName: prefixed, description: tool.description }]
        : [],
    status: () => [],
    onStatus: () => () => undefined,
    onElicitation: () => () => undefined,
    onElicitationResolved: () => () => undefined,
    addServer: async () => undefined,
    removeServer: async () => undefined,
    restartServer: async () => undefined,
    authorizeServer: () => undefined,
    respondElicitation: () => undefined,
    close: async () => undefined,
  } as unknown as McpHost;
}

function makeEngine(options: {
  dbPath: string;
  workdir: string;
  script: ScriptedEvents[];
  mcp?: McpHost;
  permissionMode?: "ask" | "auto";
}) {
  const storage = new Storage(options.dbPath);
  const provider = new ScriptedProvider(options.script);
  const engine = new Engine({
    storage,
    provider,
    tools: createNativeTools(),
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("btw-model"),
      permissionMode: options.permissionMode ?? "auto",
      now: () => "2026-11-29T00:00:00.000Z",
    },
    defaultWorkdir: options.workdir,
    ...(options.mcp ? { mcp: options.mcp } : {}),
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  return { engine, provider, events, storage };
}

function at<T>(items: T[], index: number, label: string): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Expected ${label} at index ${index}, but array length is ${items.length}`);
  }
  return item;
}

async function waitForEventCount(events: CoreEvent[], name: string, count: number) {
  const deadline = Date.now() + 5_000;
  while (events.filter((event) => event.event === name).length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${name} #${count}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Phase 5 — BTW side conversations", () => {
  it("parses /btw slash commands cleanly", () => {
    expect(parseBtwCommand("/btw check this idea")).toEqual({
      kind: "open_or_send",
      mode: "aside",
      prompt: "check this idea",
    });
    expect(parseBtwCommand("/btw:tangent completely separate")).toEqual({
      kind: "open_or_send",
      mode: "tangent",
      prompt: "completely separate",
    });
    expect(parseBtwCommand("/btw:ask what does foo.ts export?")).toEqual({
      kind: "open_or_send",
      mode: "ask",
      prompt: "what does foo.ts export?",
    });
    expect(parseBtwCommand("/btw:summarize")).toEqual({ kind: "handoff", mode: "summarize" });
    expect(parseBtwCommand("/btw:inject")).toEqual({ kind: "handoff", mode: "inject" });
    expect(parseBtwCommand("normal prompt")).toBeNull();
  });

  it("Exit gate 1: BTW exploration does not add messages or tool results to main session", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-gate1-"));
    writeFileSync(path.join(dir, "note.txt"), "BTW_FILE_CONTENT_123", "utf8");
    const { engine, provider, events, storage } = makeEngine({
      dbPath: ":memory:",
      workdir: dir,
      script: [
        // Main turn 1
        [textDelta("Main answer 1."), messageDone(10, 4)],
        // BTW step 1: read_file tool call
        [toolCall("c-btw-1", "read_file", { path: "note.txt" }), messageDone(12, 5)],
        // BTW step 2: final answer
        [textDelta("BTW_EXPLORATION_SECRET_456"), messageDone(14, 6)],
        // Main turn 2: must NOT see BTW content
        [textDelta("Main answer 2."), messageDone(11, 4)],
      ],
    });

    const session = engine.createSession({ workdir: dir });
    engine.sendMessage({ sessionId: session.id, content: "Main question 1" });
    await waitForEventCount(events, "turn.completed", 1);
    const mainMessagesBefore = storage.listMessages(session.id);

    const thread = engine.createBtwThread({ sessionId: session.id, mode: "aside" });
    engine.sendBtwMessage({ threadId: thread.id, content: "Inspect note.txt on the side" });
    await waitForEventCount(events, "btw.turn.completed", 1);

    // Main session transcript is completely untouched
    expect(storage.listMessages(session.id)).toEqual(mainMessagesBefore);
    expect(storage.listArtifacts(session.id)).toEqual([]);

    // BTW thread persisted its own transcript including tool results
    const btwMessages = storage.listBtwMessages(thread.id);
    expect(btwMessages.length).toBe(4); // user, assistant(tool_call), user(tool_result), assistant(text)

    // Next main-session provider request contains ZERO BTW text or tool outputs
    engine.sendMessage({ sessionId: session.id, content: "Main question 2" });
    await waitForEventCount(events, "turn.completed", 2);

    const mainReq2 = at(provider.requests, 3, "main provider request 2");
    const serializedMainReq2 = JSON.stringify(mainReq2);
    expect(serializedMainReq2).not.toContain("BTW_EXPLORATION_SECRET_456");
    expect(serializedMainReq2).not.toContain("BTW_FILE_CONTENT_123");
    expect(serializedMainReq2).not.toContain("Inspect note.txt on the side");
    storage.close();
  });

  it("Exit gate 2: contextless /btw:tangent shares no main-session content or MCP tools", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-gate2-"));
    const mcp = makeFakeMcp("linear", "list_issues");
    const { engine, provider, events, storage } = makeEngine({
      dbPath: ":memory:",
      workdir: dir,
      mcp,
      script: [
        // Main turn 1
        [textDelta("MAIN_ASSISTANT_CANARY_ALPHA"), messageDone(10, 4)],
        // Tangent turn 1
        [textDelta("Tangent reply."), messageDone(8, 3)],
      ],
    });

    const session = engine.createSession({ workdir: dir });
    engine.setSessionMcp({ sessionId: session.id, server: "linear", enabled: true });
    engine.setTaskState({
      sessionId: session.id,
      taskState: { goals: ["MAIN_TASK_GOAL_CANARY_BETA"] },
    });
    storage.setSummary(session.id, "m0", "MAIN_SUMMARY_CANARY_GAMMA", "2026-11-29T00:00:00.000Z");

    engine.sendMessage({ sessionId: session.id, content: "MAIN_USER_CANARY_DELTA" });
    await waitForEventCount(events, "turn.completed", 1);

    const tangent = engine.createBtwThread({ sessionId: session.id, mode: "tangent" });
    engine.sendBtwMessage({ threadId: tangent.id, content: "Quick unrelated question" });
    await waitForEventCount(events, "btw.turn.completed", 1);

    const tangentReq = at(provider.requests, 1, "tangent provider request");
    const serialized = JSON.stringify(tangentReq);
    expect(serialized).not.toContain("MAIN_USER_CANARY_DELTA");
    expect(serialized).not.toContain("MAIN_ASSISTANT_CANARY_ALPHA");
    expect(serialized).not.toContain("MAIN_TASK_GOAL_CANARY_BETA");
    expect(serialized).not.toContain("MAIN_SUMMARY_CANARY_GAMMA");
    expect(tangentReq.tools.map((t) => t.name)).not.toContain("linear__list_issues");
    expect(tangentReq.tools.map((t) => t.name)).not.toContain("read_artifact");
    storage.close();
  });

  it("Exit gate 3: read-only /btw:ask cannot write files or execute shell commands", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-gate3-"));
    writeFileSync(path.join(dir, "hello.txt"), "HELLO_READ_ONLY", "utf8");
    const mcp = makeFakeMcp("github", "create_issue");
    const { engine, provider, events, storage } = makeEngine({
      dbPath: ":memory:",
      workdir: dir,
      mcp,
      permissionMode: "auto",
      script: [
        // Model attempts write_file, bash, AND read_file in ask mode
        [
          toolCall("c-write", "write_file", { path: "pwned.txt", content: "nope" }),
          toolCall("c-bash", "bash", { command: "touch bash-ran.txt" }),
          toolCall("c-read", "read_file", { path: "hello.txt" }),
          messageDone(15, 8),
        ],
        [textDelta("Read-only complete."), messageDone(12, 4)],
      ],
    });

    const session = engine.createSession({ workdir: dir });
    engine.setSessionMcp({ sessionId: session.id, server: "github", enabled: true });

    const askThread = engine.createBtwThread({ sessionId: session.id, mode: "ask" });
    engine.sendBtwMessage({ threadId: askThread.id, content: "Inspect hello.txt" });
    await waitForEventCount(events, "btw.turn.completed", 1);

    // Schema boundary: mutating tools and MCP tools are NOT disclosed
    const askToolNames = at(provider.requests, 0, "ask provider request").tools.map((t) => t.name);
    expect(askToolNames).toContain("read_file");
    expect(askToolNames).toContain("grep");
    expect(askToolNames).toContain("glob");
    expect(askToolNames).not.toContain("write_file");
    expect(askToolNames).not.toContain("edit_file");
    expect(askToolNames).not.toContain("bash");
    expect(askToolNames).not.toContain("web_fetch");
    expect(askToolNames).not.toContain("github__create_issue");

    // Execution boundary: write_file and bash were hard-denied and never ran
    expect(existsSync(path.join(dir, "pwned.txt"))).toBe(false);
    expect(existsSync(path.join(dir, "bash-ran.txt"))).toBe(false);

    const toolEvents = events
      .filter((e) => e.event === "btw.toolcall.updated")
      .map((e) => (e.params as CoreEventMap["btw.toolcall.updated"]).call);
    const writeFinal = toolEvents.filter((c) => c.callId === "c-write").at(-1);
    const bashFinal = toolEvents.filter((c) => c.callId === "c-bash").at(-1);
    const readFinal = toolEvents.filter((c) => c.callId === "c-read").at(-1);
    expect(writeFinal?.state).toBe("denied");
    expect(bashFinal?.state).toBe("denied");
    expect(readFinal?.state).toBe("done");
    expect(readFinal?.result).toContain("HELLO_READ_ONLY");
    storage.close();
  });

  it("Exit gate 4: only explicit summarize or inject handoff changes main session context", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-gate4-"));
    const { engine, provider, events, storage } = makeEngine({
      dbPath: ":memory:",
      workdir: dir,
      script: [
        // 0: BTW turn
        [textDelta("RAW_BTW_VERBATIM_DETAIL_999"), messageDone(10, 5)],
        // 1: Main turn BEFORE handoff
        [textDelta("Main before handoff."), messageDone(10, 4)],
        // 2: Summarize handoff provider call
        [textDelta("DISTILLED_BTW_SUMMARY_777"), messageDone(12, 4)],
        // 3: Main turn AFTER summarize handoff
        [textDelta("Main after summary."), messageDone(14, 4)],
        // 4: Main turn AFTER inject handoff
        [textDelta("Main after inject."), messageDone(18, 4)],
      ],
    });

    const session = engine.createSession({ workdir: dir });
    const thread = engine.createBtwThread({ sessionId: session.id, mode: "aside" });
    engine.sendBtwMessage({ threadId: thread.id, content: "Investigate caching options" });
    await waitForEventCount(events, "btw.turn.completed", 1);

    // Main turn BEFORE handoff sees nothing from BTW
    engine.sendMessage({ sessionId: session.id, content: "Continue main task" });
    await waitForEventCount(events, "turn.completed", 1);
    expect(JSON.stringify(provider.requests[1])).not.toContain("RAW_BTW_VERBATIM_DETAIL_999");

    // Explicit /btw:summarize handoff
    const summarized = await engine.handoffBtwThread({ threadId: thread.id, mode: "summarize" });
    expect(summarized.message.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("DISTILLED_BTW_SUMMARY_777"),
    });

    // Main turn AFTER summarize sees ONLY the distilled summary, not the raw BTW detail
    engine.sendMessage({ sessionId: session.id, content: "Use the BTW summary" });
    await waitForEventCount(events, "turn.completed", 2);
    const reqAfterSummarize = JSON.stringify(provider.requests[3]);
    expect(reqAfterSummarize).toContain("DISTILLED_BTW_SUMMARY_777");
    expect(reqAfterSummarize).not.toContain("RAW_BTW_VERBATIM_DETAIL_999");

    // Explicit /btw:inject handoff brings exact full discussion
    await engine.handoffBtwThread({ threadId: thread.id, mode: "inject" });
    engine.sendMessage({ sessionId: session.id, content: "Use the full BTW discussion" });
    await waitForEventCount(events, "turn.completed", 3);
    const reqAfterInject = JSON.stringify(provider.requests[4]);
    expect(reqAfterInject).toContain("RAW_BTW_VERBATIM_DETAIL_999");
    expect(reqAfterInject).toContain("Investigate caching options");
    storage.close();
  });

  it("Exit gate 5: restart restores linked BTW thread without merging into main session", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-gate5-"));
    const dbPath = path.join(dir, "db.sqlite");

    // Lifecycle 1
    const first = makeEngine({
      dbPath,
      workdir: dir,
      script: [
        [textDelta("Main persisted reply."), messageDone(8, 3)],
        [textDelta("BTW persisted reply."), messageDone(8, 3)],
      ],
    });
    const session = first.engine.createSession({ workdir: dir });
    first.engine.sendMessage({ sessionId: session.id, content: "Main persisted prompt" });
    await waitForEventCount(first.events, "turn.completed", 1);

    const thread = first.engine.createBtwThread({ sessionId: session.id, mode: "aside" });
    first.engine.sendBtwMessage({ threadId: thread.id, content: "BTW persisted prompt" });
    await waitForEventCount(first.events, "btw.turn.completed", 1);
    first.storage.close();

    // Lifecycle 2 (simulated restart)
    const second = makeEngine({ dbPath, workdir: dir, script: [] });
    const mainOpened = second.engine.openSession({ sessionId: session.id });
    expect(mainOpened.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(mainOpened.messages)).not.toContain("BTW persisted");

    const { threads } = second.engine.listBtwThreads({ sessionId: session.id });
    expect(threads).toHaveLength(1);
    const restored = at(threads, 0, "restored BTW thread");
    expect(restored.id).toBe(thread.id);
    expect(restored.title).toBe("BTW persisted prompt");

    const btwOpened = second.engine.openBtwThread({ threadId: thread.id });
    expect(btwOpened.turnActive).toBe(false);
    expect(btwOpened.messages).toHaveLength(2);
    expect(JSON.stringify(btwOpened.messages)).toContain("BTW persisted reply.");

    // Clear and delete keep main session intact
    await second.engine.clearBtwThread({ threadId: thread.id });
    expect(second.engine.openBtwThread({ threadId: thread.id }).messages).toHaveLength(0);
    expect(second.engine.openSession({ sessionId: session.id }).messages).toHaveLength(2);

    await second.engine.deleteBtwThread({ threadId: thread.id });
    expect(second.engine.listBtwThreads({ sessionId: session.id }).threads).toHaveLength(0);
    expect(second.engine.openSession({ sessionId: session.id }).messages).toHaveLength(2);
    second.storage.close();
  });

  it("emits permission.resolved on abort, waits for cleanup on clear, and preserves tool results in handoff", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-lifecycle-"));
    writeFileSync(path.join(dir, "sample.txt"), "INSPECTED_PAYLOAD_XYZ", "utf8");
    const { engine, events, storage } = makeEngine({
      dbPath: ":memory:",
      workdir: dir,
      permissionMode: "ask",
      script: [
        // Turn 1: requests bash (triggers permission prompt) + read_file
        [
          toolCall("c-perm-1", "bash", { command: "echo hi" }),
          toolCall("c-perm-2", "read_file", { path: "sample.txt" }),
          messageDone(10, 4),
        ],
        // Turn 2 (after clear): read_file (auto-allowed) -> text
        [toolCall("c-read-2", "read_file", { path: "sample.txt" }), messageDone(10, 4)],
        [textDelta("Checked sample.txt."), messageDone(10, 4)],
      ],
    });

    const session = engine.createSession({ workdir: dir });
    const thread = engine.createBtwThread({ sessionId: session.id, mode: "aside" });
    engine.sendBtwMessage({ threadId: thread.id, content: "Run bash" });
    await waitForEventCount(events, "permission.requested", 1);

    // While paused on permission, openBtwThread reports turnActive: true and replays permission
    const reopened = engine.openBtwThread({ threadId: thread.id });
    expect(reopened.turnActive).toBe(true);
    expect(events.filter((e) => e.event === "permission.requested").length).toBeGreaterThanOrEqual(
      2,
    );

    // Clearing while awaiting permission aborts, emits permission.resolved, waits, and leaves thread empty
    await engine.clearBtwThread({ threadId: thread.id });
    expect(events.some((e) => e.event === "permission.resolved")).toBe(true);
    expect(engine.openBtwThread({ threadId: thread.id }).messages).toHaveLength(0);

    // Next turn succeeds and inject handoff includes tool call & tool result content
    engine.sendBtwMessage({ threadId: thread.id, content: "Read sample.txt" });
    await waitForEventCount(events, "btw.turn.completed", 1);
    const injected = await engine.handoffBtwThread({ threadId: thread.id, mode: "inject" });
    const injectedText = JSON.stringify(injected.message.content);
    expect(injectedText).toContain("read_file");
    expect(injectedText).toContain("INSPECTED_PAYLOAD_XYZ");
    storage.close();
  });

  it("rejects BTW creation on non-native sessions", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-btw-nonnative-"));
    const storage = new Storage(":memory:");
    const engine = new Engine({
      storage,
      provider: new ScriptedProvider([]),
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: { ...defaultEngineConfig("m"), agentBackend: "opencode" },
      defaultWorkdir: dir,
    });
    const session = engine.createSession({ workdir: dir });
    expect(() => engine.createBtwThread({ sessionId: session.id, mode: "aside" })).toThrow(
      /only supported for Native sessions/,
    );
    storage.close();
  });
});
