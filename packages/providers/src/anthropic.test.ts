import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@jd/contracts";
import { toAnthropicMessages, toUsage } from "./anthropic";

describe("toAnthropicMessages", () => {
  it("merges consecutive same-role messages", () => {
    const blocks = (text: string): ContentBlock[] => [{ type: "text", text }];
    const result = toAnthropicMessages([
      { role: "user", content: blocks("a") },
      { role: "user", content: blocks("b") },
      { role: "assistant", content: blocks("c") },
    ]);

    expect(result).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "c" }] },
    ]);
  });

  it("maps tool_call and tool_result blocks to the Anthropic wire format", () => {
    const result = toAnthropicMessages([
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          { type: "tool_call", callId: "c1", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", callId: "c1", content: "file.txt", isError: false }],
      },
    ]);

    expect(result).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          { type: "tool_use", id: "c1", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "c1", content: "file.txt" }],
      },
    ]);
  });

  it("maps usage tokens", () => {
    expect(toUsage(undefined)).toBeNull();
    expect(toUsage({ input_tokens: 3, output_tokens: 7 })).toEqual({
      inputTokens: 3,
      outputTokens: 7,
    });
  });
});
