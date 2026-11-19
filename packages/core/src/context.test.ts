import { describe, expect, it } from "vitest";
import type { Message } from "@jd/contracts";
import { historyTokenCount, splitForCompaction } from "./context";

function textMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
): Message {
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
