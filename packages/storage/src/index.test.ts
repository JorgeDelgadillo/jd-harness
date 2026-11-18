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
    const session = storage.createSession({ id: "s1", workdir: "/w", now: "2026-11-17T00:00:00.000Z" });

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
        content: [
          { type: "tool_result", callId: "c1", content: "file body", isError: false },
        ],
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
    const session = storage.createSession({ id: "s1", workdir: "/w", now: "2026-11-17T00:00:00.000Z" });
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
    const session = storage.createSession({ id: "s1", workdir: "/w", now: "2026-11-17T00:00:00.000Z" });
    storage.appendMessage({
      id: "m1",
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text: "x" }],
      createdAt: "2026-11-17T00:00:01.000Z",
      usage: null,
    });
    storage.appendUsage(
      { sessionId: session.id, provider: "p", model: "m", usage: { inputTokens: 1, outputTokens: 1 } },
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
});
