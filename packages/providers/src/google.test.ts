import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleProvider, toGoogleContents } from "./google";
import type { ProviderEvent } from "./types";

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

describe("toGoogleContents", () => {
  it("maps text, tool calls, and tool results with the call name", () => {
    const contents = toGoogleContents([
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "reading" },
          { type: "tool_call", callId: "c1", name: "read_file", input: { path: "a.txt" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", callId: "c1", content: "body", isError: false },
        ],
      },
    ]);

    expect(contents).toEqual([
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { text: "reading" },
          { functionCall: { name: "read_file", args: { path: "a.txt" } } },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "read_file",
              response: { content: "body", isError: false },
            },
          },
        ],
      },
    ]);
  });

  it("merges consecutive messages with the same role", () => {
    const contents = toGoogleContents([
      { role: "user", content: [{ type: "text", text: "one" }] },
      {
        role: "user",
        content: [{ type: "tool_result", callId: "missing", content: "two", isError: false }],
      },
    ]);
    expect(contents).toHaveLength(1);
    expect(contents[0]?.parts).toEqual([
      { text: "one" },
      {
        functionResponse: {
          name: "tool",
          response: { content: "two", isError: false },
        },
      },
    ]);
  });
});

describe("GoogleProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams text and function calls with usage", async () => {
    const sse = [
      sseChunk({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] }),
      sseChunk({ candidates: [{ content: { parts: [{ text: "world" }] } }] }),
      sseChunk({
        candidates: [
          {
            content: { parts: [{ functionCall: { name: "bash", args: { command: "ls" } } }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
      }),
    ].join("");

    const fetchMock = vi.fn(async () => new Response(streamOf([sse]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const provider = new GoogleProvider();
    const events: ProviderEvent[] = [];
    for await (const event of provider.stream(
      {
        system: "be brief",
        model: "models/gemini-2.5-pro",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [
          {
            name: "bash",
            description: "run",
            input_schema: { type: "object", properties: { command: { type: "string" } } },
          },
        ],
        maxTokens: 100,
      },
      "test-key",
    )) {
      events.push(event);
    }

    expect(events[0]).toEqual({ type: "text_delta", text: "Hello " });
    expect(events[1]).toEqual({ type: "text_delta", text: "world" });
    expect(events[2]).toMatchObject({ type: "tool_call", name: "bash", input: { command: "ls" } });
    expect(events[3]).toEqual({
      type: "message_done",
      stopReason: "end_turn",
      usage: { inputTokens: 9, outputTokens: 4 },
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(init.headers).toMatchObject({ "x-goog-api-key": "test-key" });
    const body = JSON.parse(String(init.body)) as {
      systemInstruction: unknown;
      tools: unknown;
    };
    expect(body.systemInstruction).toEqual({ parts: [{ text: "be brief" }] });
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "bash",
            description: "run",
            parameters: { type: "object", properties: { command: { type: "string" } } },
          },
        ],
      },
    ]);
  });

  it("throws with the response body on non-2xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad key", { status: 403 })),
    );
    const provider = new GoogleProvider();
    await expect(
      (async () => {
        for await (const _event of provider.stream(
          { system: "s", model: "m", messages: [], tools: [], maxTokens: 1 },
          "bad",
        )) {
          // no events
        }
      })(),
    ).rejects.toThrow(/HTTP 403/);
  });

  it("prices known Gemini models", () => {
    expect(new GoogleProvider().priceFor("gemini-2.5-pro")).toEqual({
      inputPerMTok: 1.25,
      outputPerMTok: 10,
    });
    expect(new GoogleProvider().priceFor("unknown")).toBeNull();
  });
});
