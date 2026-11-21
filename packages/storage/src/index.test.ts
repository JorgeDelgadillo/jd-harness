import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message, PermissionRule } from "@jd/contracts";
import { Storage } from "./index";

const storages: Storage[] = [];

function makeStorage(): { storage: Storage; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "jd-storage-"));
  const storage = new Storage(path.join(dir, "db.sqlite"));
  storages.push(storage);
  return { storage, dir };
}

afterEach(() => {
  for (const storage of storages.splice(0)) storage.close();
});

describe("storage", () => {
  it("creates, lists, and fetches sessions", () => {
    const { storage } = makeStorage();
    const a = storage.createSession({
      id: "s1",
      workdir: "/tmp/a",
      title: "First",
      now: "2026-11-17T00:00:00.000Z",
    });
    storage.createSession({ id: "s2", workdir: "/tmp/b", now: "2026-11-17T00:01:00.000Z" });

    expect(storage.getSession("s1")).toEqual(a);
    expect(storage.getSession("missing")).toBeNull();
    // Most recently updated first.
    expect(storage.listSessions().map((s) => s.id)).toEqual(["s2", "s1"]);
  });

  it("round-trips messages with all block types, in order", () => {
    const { storage } = makeStorage();
    const session = storage.createSession({
      id: "s1",
      workdir: "/w",
      now: "2026-11-17T00:00:00.000Z",
    });

    const messages: Message[] = [
      {
        id: "m1",
        sessionId: session.id,
        role: "user",
        content: [{ type: "text", text: "hello" }],
        createdAt: "2026-11-17T00:00:01.000Z",
        usage: null,
      },
      {
        id: "m2",
        sessionId: session.id,
        role: "assistant",
        content: [
          { type: "text", text: "reading" },
          { type: "tool_call", callId: "c1", name: "read_file", input: { path: "a.txt" } },
        ],
        createdAt: "2026-11-17T00:00:02.000Z",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        id: "m3",
        sessionId: session.id,
        role: "user",
        content: [{ type: "tool_result", callId: "c1", content: "file body", isError: false }],
        createdAt: "2026-11-17T00:00:03.000Z",
        usage: null,
      },
    ];
    for (const message of messages) storage.appendMessage(message);

    expect(storage.listMessages(session.id)).toEqual(messages);
    expect(storage.getSession(session.id)?.updatedAt).toBe("2026-11-17T00:00:03.000Z");
  });

  it("accumulates usage per session", () => {
    const { storage } = makeStorage();
    const session = storage.createSession({
      id: "s1",
      workdir: "/w",
      now: "2026-11-17T00:00:00.000Z",
    });
    const usage = { inputTokens: 100, outputTokens: 40 };
    storage.appendUsage({ sessionId: session.id, provider: "anthropic", model: "m", usage }, "t1");
    storage.appendUsage({ sessionId: session.id, provider: "anthropic", model: "m", usage }, "t2");

    expect(storage.getSessionUsage(session.id)).toEqual({
      inputTokens: 200,
      outputTokens: 80,
      turns: 2,
    });
  });

  it("stores and lists permission rules", () => {
    const { storage } = makeStorage();
    const rule: PermissionRule = {
      tool: "bash",
      pattern: "npm test",
      effect: "allow",
      scope: "global",
      createdAt: "2026-11-17T00:00:00.000Z",
    };
    storage.addRule(rule, rule.createdAt);
    expect(storage.listRules()).toEqual([rule]);
  });

  it("deleting a session cascades to messages and usage", () => {
    const { storage } = makeStorage();
    const session = storage.createSession({
      id: "s1",
      workdir: "/w",
      now: "2026-11-17T00:00:00.000Z",
    });
    storage.appendMessage({
      id: "m1",
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text: "x" }],
      createdAt: "2026-11-17T00:00:01.000Z",
      usage: null,
    });
    storage.appendUsage(
      {
        sessionId: session.id,
        provider: "p",
        model: "m",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      "2026-11-17T00:00:02.000Z",
    );

    storage.deleteSession(session.id);

    expect(storage.getSession(session.id)).toBeNull();
    expect(storage.listMessages(session.id)).toEqual([]);
    expect(storage.getSessionUsage(session.id)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
    });
  });

  it("stores the agent backend, OpenCode session id, and usage state", () => {
    const { storage } = makeStorage();
    const session = storage.createSession({
      id: "s1",
      workdir: "/w",
      backend: "opencode",
      now: "2026-11-20T00:00:00.000Z",
    });
    expect(session.backend).toBe("opencode");
    expect(storage.getSession("s1")?.backend).toBe("opencode");

    storage.setOpenCodeSessionId("s1", "oc_123");
    expect(storage.getOpenCodeSessionId("s1")).toBe("oc_123");
    expect(storage.getOpenCodeUsageState("s1")).toBeNull();
    storage.setOpenCodeUsageState("s1", {
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.02,
    });
    expect(storage.getOpenCodeUsageState("s1")).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.02,
    });

    storage.deleteSession("s1");
    expect(storage.getOpenCodeSessionId("s1")).toBeNull();
    expect(storage.getOpenCodeUsageState("s1")).toBeNull();
  });

  it("groups priced usage by session and model", () => {
    const { storage } = makeStorage();
    const a = storage.createSession({
      id: "s1",
      workdir: "/w",
      title: "Alpha",
      now: "2026-11-17T00:00:00.000Z",
    });
    const b = storage.createSession({
      id: "s2",
      workdir: "/w",
      title: "Beta",
      now: "2026-11-17T00:01:00.000Z",
    });
    storage.appendUsage(
      {
        sessionId: a.id,
        provider: "anthropic",
        model: "m",
        usage: { inputTokens: 100, outputTokens: 40 },
        inputCostUsd: 0.001,
        outputCostUsd: 0.002,
      },
      "t1",
    );
    storage.appendUsage(
      {
        sessionId: a.id,
        provider: "anthropic",
        model: "m",
        usage: { inputTokens: 100, outputTokens: 40 },
        inputCostUsd: 0.001,
        outputCostUsd: 0.002,
      },
      "t2",
    );
    storage.appendUsage(
      {
        sessionId: a.id,
        provider: "openrouter",
        model: "n",
        usage: { inputTokens: 50, outputTokens: 10 },
      },
      "t3",
    );
    storage.appendUsage(
      {
        sessionId: b.id,
        provider: "ollama",
        model: "local",
        usage: { inputTokens: 5, outputTokens: 5 },
        inputCostUsd: 0,
        outputCostUsd: 0,
      },
      "t4",
    );

    const [alpha, beta] = storage.getUsageBreakdown();
    expect(alpha).toMatchObject({
      sessionId: "s1",
      title: "Alpha",
      turns: 3,
      inputTokens: 250,
      outputTokens: 90,
      unpricedTurns: 1,
    });
    expect(alpha?.costUsd).toBeCloseTo(0.006, 6);
    expect(alpha?.byModel).toHaveLength(2);
    expect(alpha?.byModel.find((model) => model.model === "n")?.unpricedTurns).toBe(1);
    expect(beta).toMatchObject({ sessionId: "s2", turns: 1, costUsd: 0, unpricedTurns: 0 });

    expect(storage.getUsageBreakdown("s2").map((session) => session.sessionId)).toEqual(["s2"]);
    expect(storage.getUsageBreakdown("missing")).toEqual([]);
  });

  it("searches message text across sessions, case-insensitively", () => {
    const { storage } = makeStorage();
    const a = storage.createSession({
      id: "s1",
      workdir: "/w",
      title: "Parser work",
      now: "2026-11-17T00:00:00.000Z",
    });
    const b = storage.createSession({
      id: "s2",
      workdir: "/w",
      title: "Other",
      now: "2026-11-17T00:01:00.000Z",
    });
    storage.appendMessage({
      id: "m1",
      sessionId: a.id,
      role: "user",
      content: [{ type: "text", text: "Fix the parser bug in lexer.ts" }],
      createdAt: "2026-11-17T00:00:01.000Z",
      usage: null,
    });
    storage.appendMessage({
      id: "m2",
      sessionId: b.id,
      role: "assistant",
      content: [{ type: "text", text: "unrelated" }],
      createdAt: "2026-11-17T00:00:02.000Z",
      usage: null,
    });
    storage.appendMessage({
      id: "m3",
      sessionId: a.id,
      role: "user",
      content: [{ type: "text", text: "progress is 100% and _literal_" }],
      createdAt: "2026-11-17T00:00:03.000Z",
      usage: null,
    });

    const hits = storage.searchMessages("PARSER");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      messageId: "m1",
      sessionId: "s1",
      sessionTitle: "Parser work",
      role: "user",
    });
    expect(hits[0]?.content).toEqual([{ type: "text", text: "Fix the parser bug in lexer.ts" }]);
    expect(storage.searchMessages("parser", 1)).toHaveLength(1);
    expect(storage.searchMessages("nothing-matches")).toEqual([]);
    expect(storage.searchMessages("100%").map((hit) => hit.messageId)).toEqual(["m3"]);
    expect(storage.searchMessages("_literal_").map((hit) => hit.messageId)).toEqual(["m3"]);
  });

  it("stores rolling context summaries and deletes them with the session", () => {
    const { storage } = makeStorage();
    const session = storage.createSession({ id: "s1", workdir: "/w", now: "t0" });
    expect(storage.getSummary(session.id)).toBeNull();

    storage.setSummary(session.id, "m1", "first summary", "t1");
    expect(storage.getSummary(session.id)).toEqual({
      throughMessageId: "m1",
      summary: "first summary",
      createdAt: "t1",
    });
    storage.setSummary(session.id, "m2", "second summary", "t2");
    expect(storage.getSummary(session.id)).toMatchObject({
      throughMessageId: "m2",
      summary: "second summary",
    });

    storage.deleteSession(session.id);
    expect(storage.getSummary(session.id)).toBeNull();
  });
});
