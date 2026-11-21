import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "./types";
import {
  OpenRouterProvider,
  readSseData,
  toModelInfo,
  toOpenRouterMessages,
  toOpenRouterTools,
} from "./openrouter";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

const sseChunk = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

describe("toOpenRouterMessages", () => {
  it("maps system, user text, assistant tool calls, and tool results", () => {
    const messages = toOpenRouterMessages("sys", [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "sure" },
          { type: "tool_call", callId: "call_1", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", callId: "call_1", content: "a.txt", isError: false }],
      },
    ]);

    expect(messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: "sure",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "bash", arguments: '{"command":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
    ]);
  });
});

describe("toOpenRouterTools", () => {
  it("maps tool schemas to the function-calling wire shape", () => {
    expect(
      toOpenRouterTools([
        { name: "read_file", description: "reads", input_schema: { type: "object" } },
      ]),
    ).toEqual([
      {
        type: "function",
        function: { name: "read_file", description: "reads", parameters: { type: "object" } },
      },
    ]);
  });
});

describe("readSseData", () => {
  it("parses data lines with awkward chunk boundaries and CRLF", async () => {
    const stream = streamOf(['data: {"a":1}\n\ndata: [DO', 'NE]\n\ndata: {"b":2}\r\n\r\n']);
    const out: string[] = [];
    for await (const payload of readSseData(stream)) out.push(payload);
    expect(out).toEqual(['{"a":1}', "[DONE]", '{"b":2}']);
  });
});

describe("toModelInfo", () => {
  it("keeps tool-capable models and converts per-token prices to per-MTok", () => {
    expect(
      toModelInfo({
        id: "anthropic/claude-sonnet-5.5",
        name: "Claude Sonnet 5.5",
        supported_parameters: ["tools", "temperature"],
        context_length: 1_000_000,
        pricing: { prompt: "0.000002", completion: "0.00001" },
      }),
    ).toEqual({
      id: "anthropic/claude-sonnet-5.5",
      name: "Claude Sonnet 5.5",
      contextLength: 1_000_000,
      inputPricePerMTok: 2,
      outputPricePerMTok: 10,
    });
  });

  it("drops models without tool support", () => {
    expect(toModelInfo({ id: "x/no-tools", supported_parameters: ["temperature"] })).toBeNull();
  });
});

describe("OpenRouterProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams text, accumulates tool calls across chunks, and reports usage", async () => {
    const sse = [
      sseChunk({ choices: [{ delta: { content: "Reading" } }] }),
      sseChunk({ choices: [{ delta: { content: " files" } }] }),
      sseChunk({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: "call_9", function: { name: "bash", arguments: '{"comm' } },
              ],
            },
          },
        ],
      }),
      sseChunk({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }],
            },
          },
        ],
      }),
      sseChunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      sseChunk({ usage: { prompt_tokens: 12, completion_tokens: 7 } }),
      "data: [DONE]\n\n",
    ].join("");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(streamOf([sse]), { status: 200 })),
    );

    const provider = new OpenRouterProvider();
    const events: ProviderEvent[] = [];
    for await (const event of provider.stream(
      { system: "s", model: "m", messages: [], tools: [], maxTokens: 100 },
      "test-key",
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "text_delta", text: "Reading" },
      { type: "text_delta", text: " files" },
      { type: "tool_call", callId: "call_9", name: "bash", input: { command: "ls" } },
      {
        type: "message_done",
        stopReason: "tool_calls",
        usage: { inputTokens: 12, outputTokens: 7 },
      },
    ]);
  });

  it("throws with the response body on non-2xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid api key", { status: 401 })),
    );

    const provider = new OpenRouterProvider();
    await expect(
      (async () => {
        for await (const _event of provider.stream(
          { system: "s", model: "m", messages: [], tools: [], maxTokens: 100 },
          "bad-key",
        )) {
          // no events expected
        }
      })(),
    ).rejects.toThrow(/HTTP 401/);
  });
});
