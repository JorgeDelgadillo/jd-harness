import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  CoreEvent,
  CoreEventMap,
  Message,
  ModelInfo,
  PermissionRequest,
  SessionUsage,
  ToolCallInfo,
} from "@jd/contracts";
import {
  ScriptedProvider,
  errorEvent,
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
    defaultWorkdir: dir,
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
    const lastUsage = as<{ usage: SessionUsage }>(
      usageEvents[usageEvents.length - 1] as CoreEvent,
    ).usage;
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
    expect(
      rules.some((r) => r.tool === "bash" && r.pattern === "echo hi" && r.effect === "allow"),
    ).toBe(true);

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

  it("aborts a streaming turn and persists the partial text", async () => {
    const { engine, events, storage } = setup([
      [textDelta("star"), sleepEvent(30_000), messageDone(1, 1)],
      [textDelta("after restart"), messageDone(1, 1)],
    ]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "long task" });
    await waitFor(events, (e) => e.event === "message.delta");

    engine.abortTurn({ sessionId: session.id });
    await waitFor(events, (e) => e.event === "turn.aborted");
    expect(events.some((e) => e.event === "turn.completed")).toBe(false);

    const partial = storage
      .listMessages(session.id)
      .find((message) => message.role === "assistant");
    expect(partial?.content[0]).toEqual({ type: "text", text: "star" });

    // The turn slot was released: a new send works immediately.
    events.length = 0;
    engine.sendMessage({ sessionId: session.id, content: "try again" });
    await waitFor(events, (e) => e.event === "turn.completed");
    expect(events.filter((e) => e.event === "message.delta")).toHaveLength(1);
  });

  it("retries retryable provider errors before the first token", async () => {
    const rateLimited = Object.assign(new Error("rate limited"), { status: 429 });
    const { engine, events, storage, provider } = setup([
      [errorEvent(rateLimited)],
      [textDelta("recovered"), messageDone(1, 1)],
    ]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "hello" });
    await waitFor(events, (e) => e.event === "turn.completed");

    expect(provider.requests).toHaveLength(2);
    expect(
      events.some(
        (event) =>
          event.event === "log" &&
          as<CoreEventMap["log"]>(event).message.includes("retrying in 500ms"),
      ),
    ).toBe(true);
    const assistant = storage
      .listMessages(session.id)
      .find((message) => message.role === "assistant");
    expect(assistant?.content[0]).toEqual({ type: "text", text: "recovered" });
  });

  it("does not retry non-retryable provider errors", async () => {
    const unauthorized = Object.assign(new Error("invalid api key"), { status: 401 });
    const { engine, events, provider } = setup([[errorEvent(unauthorized)]]);

    const session = engine.createSession({ workdir: freshWorkdir() });
    engine.sendMessage({ sessionId: session.id, content: "hello" });
    await waitFor(events, (e) => e.event === "turn.completed");

    expect(provider.requests).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.event === "log" && as<CoreEventMap["log"]>(event).message === "invalid api key",
      ),
    ).toBe(true);
  });

  it("reports a missing secret instead of failing silently", async () => {
    const storage = new Storage(":memory:");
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
    expect(
      events.some((e) => e.event === "log" && as<{ level: string }>(e).level === "error"),
    ).toBe(true);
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

  it("records priced usage from the provider", async () => {
    const workdir = freshWorkdir();
    const storage = new Storage(":memory:");
    const provider = new ScriptedProvider(
      [[textDelta("done"), messageDone(1_000_000, 1_000_000)]],
      { inputPerMTok: 2, outputPerMTok: 10 },
    );
    const engine = new Engine({
      storage,
      provider,
      tools: createNativeTools(),
      secrets: new MemorySecrets([["anthropic_api_key", "k"]]),
      config: { ...defaultEngineConfig("priced"), now: () => "2026-11-17T00:00:00.000Z" },
    });
    const events: CoreEvent[] = [];
    engine.onEvent((event) => events.push(event));
    const session = engine.createSession({ workdir });
    engine.sendMessage({ sessionId: session.id, content: "hi" });
    await waitFor(events, (event) => event.event === "turn.completed");

    const usage = engine.getUsage({ sessionId: session.id });
    expect(usage.sessions[0]).toMatchObject({
      sessionId: session.id,
      turns: 1,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      costUsd: 12,
      unpricedTurns: 0,
    });
  });

  it("branches a session from a message and keeps its tool results", () => {
    const { engine, storage } = setup([]);
    const workdir = freshWorkdir();
    const source = engine.createSession({ workdir, title: "Original" });
    storage.appendMessage({
      id: "m1",
      sessionId: source.id,
      role: "user",
      content: [{ type: "text", text: "read it" }],
      createdAt: "2026-11-17T00:00:01.000Z",
      usage: null,
    });
    storage.appendMessage({
      id: "m2",
      sessionId: source.id,
      role: "assistant",
      content: [{ type: "tool_call", callId: "c1", name: "read_file", input: { path: "a" } }],
      createdAt: "2026-11-17T00:00:02.000Z",
      usage: null,
    });
    storage.appendMessage({
      id: "m3",
      sessionId: source.id,
      role: "user",
      content: [{ type: "tool_result", callId: "c1", content: "body", isError: false }],
      createdAt: "2026-11-17T00:00:03.000Z",
      usage: null,
    });
    storage.appendMessage({
      id: "m4",
      sessionId: source.id,
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      createdAt: "2026-11-17T00:00:04.000Z",
      usage: null,
    });

    const { session } = engine.branchSession({ sessionId: source.id, messageId: "m2" });
    expect(session.workdir).toBe(workdir);
    expect(session.title).toBe("Original (branch)");
    const messages = storage.listMessages(session.id);
    expect(messages).toHaveLength(3);
    expect(messages.map((message) => message.content[0]?.type)).toEqual([
      "text",
      "tool_call",
      "tool_result",
    ]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(3);
  });

  it("keeps the configured default workdir as a headless fallback", () => {
    const defaultWorkdir = freshWorkdir();
    const { engine } = setup([], defaultWorkdir);
    const first = engine.createSession({});
    const second = engine.createSession({});
    expect(first.workdir).toBe(defaultWorkdir);
    expect(second.workdir).toBe(defaultWorkdir);
    expect(second.projectId).toBe(first.projectId);
  });

  it("creates projects and scopes sessions by projectId", () => {
    const { engine, storage } = setup([]);
    const project = engine.createProject({ name: "Other", workdir: freshWorkdir() });
    const session = engine.createSession({ projectId: project.id });

    expect(session.projectId).toBe(project.id);
    expect(session.workdir).toBe(project.workdir);
    expect(engine.listProjects().projects.map((candidate) => candidate.id)).toContain(project.id);
    expect(() => engine.createSession({ projectId: "missing" })).toThrow(/unknown project/i);
    expect(() => engine.createSession({ projectId: "" })).toThrow(/unknown project/i);

    engine.deleteProject({ projectId: project.id });
    expect(storage.getSession(session.id)).toBeNull();
    expect(engine.listProjects().projects).toEqual([]);
  });

  it("aborts active turns when deleting a project", async () => {
    const { engine, events, storage } = setup([
      [textDelta("working"), sleepEvent(5_000), messageDone(1, 1)],
    ]);
    const project = engine.createProject({ name: "Active", workdir: freshWorkdir() });
    const session = engine.createSession({ projectId: project.id });

    engine.sendMessage({ sessionId: session.id, content: "run" });
    await waitFor(events, (e) => e.event === "message.delta", "delta");

    engine.deleteProject({ projectId: project.id });
    await waitFor(events, (e) => e.event === "turn.aborted", "turn.aborted");

    expect(storage.getProject(project.id)).toBeNull();
    expect(storage.getSession(session.id)).toBeNull();
    expect(events.filter((e) => e.event === "log" && e.params["level"] === "error")).toEqual([]);
  });

  it("rejects files instead of project directories", () => {
    const { engine } = setup([]);
    const file = path.join(freshWorkdir(), "not-a-directory.txt");
    writeFileSync(file, "x");
    expect(() => engine.createProject({ name: "Invalid", workdir: file })).toThrow(/directory/i);
  });

  it("lists and reads files inside the session workdir", () => {
    const workdir = freshWorkdir();
    writeFileSync(path.join(workdir, "a.txt"), "hello");
    writeFileSync(path.join(workdir, "bin.dat"), Buffer.from([0, 1, 2, 0]));
    mkdirSync(path.join(workdir, "src"));
    writeFileSync(path.join(workdir, "src", "b.ts"), "export {}");
    mkdirSync(path.join(workdir, "node_modules"));
    const { engine } = setup([], workdir);
    const session = engine.createSession({ workdir });

    const root = engine.listFiles({ sessionId: session.id });
    expect(root.entries.map((entry) => entry.name)).toEqual(["src", "a.txt", "bin.dat"]);
    expect(root.entries[0]).toMatchObject({ name: "src", type: "directory", path: "src" });
    expect(root.entries[1]).toMatchObject({ name: "a.txt", type: "file", path: "a.txt" });

    const nested = engine.listFiles({ sessionId: session.id, path: "src" });
    expect(nested.entries[0]).toMatchObject({
      name: "b.ts",
      type: "file",
      path: "src/b.ts",
    });

    expect(engine.readFile({ sessionId: session.id, path: "a.txt" })).toEqual({
      path: "a.txt",
      content: "hello",
      truncated: false,
      binary: false,
    });
    expect(engine.readFile({ sessionId: session.id, path: "bin.dat" })).toMatchObject({
      binary: true,
      content: "",
    });
    expect(() => engine.readFile({ sessionId: session.id, path: "../outside.txt" })).toThrow(
      /escapes/,
    );
    expect(() => engine.listFiles({ sessionId: session.id, path: "../" })).toThrow(/escapes/);
  });

  it("reports git status and diffs", async () => {
    const workdir = freshWorkdir();
    execFileSync("git", ["init", "-b", "main"], { cwd: workdir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workdir });
    execFileSync("git", ["config", "user.name", "jd-harness test"], { cwd: workdir });
    writeFileSync(path.join(workdir, "a.txt"), "one\n");
    execFileSync("git", ["add", "a.txt"], { cwd: workdir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: workdir });

    writeFileSync(path.join(workdir, "a.txt"), "two\n");
    writeFileSync(path.join(workdir, "new.txt"), "new\n");

    const { engine } = setup([], workdir);
    const session = engine.createSession({ workdir });

    const { status } = await engine.gitStatus({ sessionId: session.id });
    expect(status.isRepo).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "a.txt", staged: false, unstaged: true }),
        expect.objectContaining({ path: "new.txt", untracked: true, staged: false }),
      ]),
    );

    const unstaged = await engine.gitDiff({
      sessionId: session.id,
      path: "a.txt",
      staged: false,
    });
    expect(unstaged.diff).toContain("-one");
    expect(unstaged.diff).toContain("+two");

    const untracked = await engine.gitDiff({
      sessionId: session.id,
      path: "new.txt",
      staged: false,
    });
    expect(untracked.diff).toContain("+new");

    execFileSync("git", ["add", "a.txt"], { cwd: workdir });
    const stagedStatus = await engine.gitStatus({ sessionId: session.id });
    expect(stagedStatus.status.files.find((entry) => entry.path === "a.txt")?.staged).toBe(true);
    const staged = await engine.gitDiff({
      sessionId: session.id,
      path: "a.txt",
      staged: true,
    });
    expect(staged.diff).toContain("+two");
  });

  it("reports when the workdir is not a git repository", async () => {
    const workdir = freshWorkdir();
    const { engine } = setup([], workdir);
    const session = engine.createSession({ workdir });
    const { status } = await engine.gitStatus({ sessionId: session.id });
    expect(status.available).toBe(true);
    expect(status.isRepo).toBe(false);
  });

  it("switches the backend of an empty session and rejects a non-empty one", () => {
    const { engine, storage } = setup([]);
    const workdir = freshWorkdir();
    const session = engine.createSession({ workdir });
    expect(session.backend).toBe("native");

    const switched = engine.setSessionBackend({ sessionId: session.id, backend: "opencode" });
    expect(switched.session.backend).toBe("opencode");
    expect(storage.getSession(session.id)?.backend).toBe("opencode");

    storage.appendMessage({
      id: "m1",
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text: "hello" }],
      createdAt: "2026-11-20T00:00:00.000Z",
      usage: null,
    });
    expect(() => engine.setSessionBackend({ sessionId: session.id, backend: "native" })).toThrow(
      /before the first message/,
    );
  });

  it("searches sessions and exports them to the workdir", () => {
    const { engine, storage } = setup([]);
    const workdir = freshWorkdir();
    const session = engine.createSession({ workdir, title: "Search me" });
    storage.appendMessage({
      id: "m1",
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text: "please find the needle in here" }],
      createdAt: "2026-11-17T00:00:01.000Z",
      usage: null,
    });

    const { hits } = engine.searchSessions({ query: "needle" });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sessionId: session.id, role: "user" });
    expect(hits[0]?.snippet).toContain("needle");

    const markdown = engine.exportSession({ sessionId: session.id, format: "markdown" });
    expect(existsSync(markdown.path)).toBe(true);
    expect(readFileSync(markdown.path, "utf8")).toContain("please find the needle");

    const json = engine.exportSession({ sessionId: session.id, format: "json" });
    const payload = JSON.parse(readFileSync(json.path, "utf8")) as {
      session: { id: string };
      messages: Message[];
    };
    expect(payload.session.id).toBe(session.id);
    expect(payload.messages).toHaveLength(1);
  });

  it("swaps providers through the configured hook", () => {
    const storage = new Storage(":memory:");
    const engine = new Engine({
      storage,
      provider: new ScriptedProvider([]),
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("old-model"),
      setProvider: (provider) => ({
        provider: new ScriptedProvider([]),
        model: `${provider}-model`,
        secretKey: `${provider}_key`,
      }),
    });

    expect(engine.setProvider({ provider: "openai" })).toEqual({
      ok: true,
      provider: "scripted",
      model: "openai-model",
      secretKey: "openai_key",
      requiresApiKey: true,
    });
    expect(engine.getConfig()).toMatchObject({
      provider: "scripted",
      model: "openai-model",
      secretKey: "openai_key",
      requiresApiKey: true,
    });

    const fixed = new Engine({
      storage,
      provider: new ScriptedProvider([]),
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("m"),
    });
    expect(() => fixed.setProvider({ provider: "openai" })).toThrow(/not configured/);
  });

  it("auto-approves tools without prompting and still honors deny rules", async () => {
    const workdir = freshWorkdir();
    const storage = new Storage(":memory:");
    const provider = new ScriptedProvider([
      [toolCall("c1", "bash", { command: "echo auto-approved" }), messageDone(5, 2)],
      [textDelta("done"), messageDone(1, 1)],
    ]);
    const engine = new Engine({
      storage,
      provider,
      tools: createNativeTools(),
      secrets: new MemorySecrets([["anthropic_api_key", "k"]]),
      config: {
        ...defaultEngineConfig("m"),
        permissionMode: "auto",
        now: () => "2026-11-17T00:00:00.000Z",
      },
    });
    const events: CoreEvent[] = [];
    engine.onEvent((event) => events.push(event));
    const session = engine.createSession({ workdir });

    engine.sendMessage({ sessionId: session.id, content: "run it" });
    await waitFor(events, (event) => event.event === "turn.completed");

    expect(events.some((event) => event.event === "permission.requested")).toBe(false);
    const calls = events
      .filter((event) => event.event === "toolcall.updated")
      .map((event) => as<{ call: ToolCallInfo }>(event).call);
    expect(calls.at(-1)?.state).toBe("done");
    expect(calls.at(-1)?.result).toContain("auto-approved");

    // An explicit deny rule wins over the global auto-approve posture.
    storage.addRule(
      {
        tool: "bash",
        pattern: "rm -rf",
        effect: "deny",
        scope: "project",
        createdAt: "2026-11-17T00:00:00.000Z",
      },
      "2026-11-17T00:00:00.000Z",
    );
    const deniedEngine = new Engine({
      storage,
      provider: new ScriptedProvider([
        [toolCall("c2", "bash", { command: "rm -rf /tmp/x" }), messageDone(5, 2)],
      ]),
      tools: createNativeTools(),
      secrets: new MemorySecrets([["anthropic_api_key", "k"]]),
      config: {
        ...defaultEngineConfig("m"),
        permissionMode: "auto",
        now: () => "2026-11-17T00:00:00.000Z",
      },
    });
    const deniedEvents: CoreEvent[] = [];
    deniedEngine.onEvent((event) => deniedEvents.push(event));
    deniedEngine.sendMessage({ sessionId: session.id, content: "delete" });
    await waitFor(deniedEvents, (event) => event.event === "turn.completed");
    const deniedCalls = deniedEvents
      .filter((event) => event.event === "toolcall.updated")
      .map((event) => as<{ call: ToolCallInfo }>(event).call);
    expect(deniedCalls.at(-1)?.state).toBe("denied");
    expect(deniedEvents.some((event) => event.event === "permission.requested")).toBe(false);
  });

  it("sets and persists the permission mode", () => {
    const changes: string[] = [];
    const engine = new Engine({
      storage: new Storage(":memory:"),
      provider: new ScriptedProvider([]),
      tools: createNativeTools(),
      secrets: new MemorySecrets(),
      config: defaultEngineConfig("m"),
      onPermissionModeChange: (mode) => changes.push(mode),
    });

    expect(engine.setPermissionMode({ mode: "auto" })).toEqual({ ok: true, mode: "auto" });
    expect(engine.getConfig().permissionMode).toBe("auto");
    expect(changes).toEqual(["auto"]);
    expect(() => engine.setPermissionMode({ mode: "nope" as never })).toThrow(/ask.*auto/);
  });

  it("compacts a long history into a stored running summary", async () => {
    const workdir = freshWorkdir();
    const storage = new Storage(":memory:");
    const provider = new ScriptedProvider([
      [textDelta("Earlier: we built the parser and fixed lexer.ts."), messageDone(100, 40)],
      [textDelta("continuing"), messageDone(10, 5)],
    ]);
    const engine = new Engine({
      storage,
      provider,
      tools: createNativeTools(),
      secrets: new MemorySecrets([["anthropic_api_key", "k"]]),
      config: {
        ...defaultEngineConfig("m"),
        maxContextTokens: 120,
        now: () => "2026-11-17T00:00:00.000Z",
      },
    });
    const events: CoreEvent[] = [];
    engine.onEvent((event) => events.push(event));
    const session = engine.createSession({ workdir });
    for (let index = 0; index < 12; index += 1) {
      storage.appendMessage({
        id: `seed${index}`,
        sessionId: session.id,
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `seed ${index} ${"y".repeat(100)}` }],
        createdAt: "2026-11-17T00:00:00.000Z",
        usage: null,
      });
    }

    engine.sendMessage({ sessionId: session.id, content: "What next?" });
    await waitFor(events, (event) => event.event === "turn.completed");

    const summary = storage.getSummary(session.id);
    expect(summary?.summary).toContain("parser");
    expect(summary?.throughMessageId).toBe("seed11");

    const mainRequest = provider.requests.at(-1);
    expect(JSON.stringify(mainRequest?.messages[0]?.content)).toContain(
      "Summary of the earlier conversation",
    );
    expect(storage.getSessionUsage(session.id).turns).toBe(2);
    expect(events.some((event) => event.event === "usage.updated")).toBe(true);
  });
});

/** A throwaway directory for tests that do not touch the filesystem. */
function freshWorkdir(): string {
  return mkdtempSync(path.join(tmpdir(), "jd-engine-"));
}
