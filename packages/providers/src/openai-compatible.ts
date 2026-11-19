import { randomUUID } from "node:crypto";
import type { ContentBlock, ModelInfo, Usage } from "@jd/contracts";
import type {
  LlmProvider,
  ModelPrice,
  ProviderEvent,
  ProviderMessage,
  ProviderRequest,
  ToolSchema,
} from "./types";

const DEFAULT_HEADERS: Record<string, string> = {
  "http-referer": "https://github.com/JorgeDelgadillo/jd-harness",
  "x-title": "jd-harness",
};

export interface OpenAICompatibleMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface ToolCallChunk {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: ToolCallChunk[] };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; code?: number };
}

export interface OpenAICompatibleOptions {
  name: string;
  /** Full chat-completions URL. */
  apiUrl: string;
  extraHeaders?: Record<string, string>;
  requiresApiKey?: boolean;
  /** Some local servers reject `stream_options`; default true. */
  includeUsageOption?: boolean;
}

/**
 * Shared OpenAI-compatible chat-completions implementation (OpenAI,
 * OpenRouter, Ollama's /v1 endpoint, and most gateways).
 */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly name: string;
  readonly requiresApiKey: boolean;
  private readonly options: OpenAICompatibleOptions;

  constructor(options: OpenAICompatibleOptions) {
    this.name = options.name;
    this.requiresApiKey = options.requiresApiKey ?? true;
    this.options = options;
  }

  async *stream(
    req: ProviderRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    yield* streamOpenAICompatible(this.options, req, apiKey, signal);
  }

  /** Subclasses override when the server publishes a model catalog. */
  async listModels(_apiKey?: string): Promise<ModelInfo[]> {
    return [];
  }

  /** Subclasses override when pricing is known. */
  priceFor(_model: string): ModelPrice | null {
    return null;
  }
}

export async function* streamOpenAICompatible(
  options: OpenAICompatibleOptions,
  req: ProviderRequest,
  apiKey: string,
  signal?: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...DEFAULT_HEADERS,
    ...options.extraHeaders,
  };
  if (options.requiresApiKey !== false && apiKey.length > 0) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  const response = await fetch(options.apiUrl, {
    method: "POST",
    signal: signal ?? null,
    headers,
    body: JSON.stringify({
      model: req.model,
      messages: toOpenAICompatibleMessages(req.system, req.messages),
      tools: toOpenAICompatibleTools(req.tools),
      max_tokens: req.maxTokens,
      stream: true,
      ...(options.includeUsageOption !== false
        ? { stream_options: { include_usage: true } }
        : {}),
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`${options.name} request failed: HTTP ${response.status} ${body.slice(0, 500)}`);
  }
  if (!response.body) {
    throw new Error(`${options.name} response has no body`);
  }

  const calls = new Map<number, { id: string; name: string; args: string }>();
  let usage: Usage | null = null;
  let stopReason = "end_turn";

  for await (const payload of readSseData(response.body)) {
    if (payload === "[DONE]") break;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      continue; // ignore keep-alive or malformed lines
    }
    if (chunk.error) {
      throw new Error(chunk.error.message ?? `${options.name} stream error`);
    }
    if (chunk.usage) {
      usage = {
        inputTokens: chunk.usage.prompt_tokens ?? 0,
        outputTokens: chunk.usage.completion_tokens ?? 0,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;

    if (choice.delta?.content) {
      yield { type: "text_delta", text: choice.delta.content };
    }
    if (choice.delta?.tool_calls) {
      for (const part of choice.delta.tool_calls) {
        const current = calls.get(part.index) ?? { id: "", name: "", args: "" };
        if (part.id) current.id = part.id;
        if (part.function?.name) current.name += part.function.name;
        if (part.function?.arguments) current.args += part.function.arguments;
        calls.set(part.index, current);
      }
    }
    if (choice.finish_reason) stopReason = choice.finish_reason;
  }

  for (const call of calls.values()) {
    if (call.name.length === 0) continue;
    yield {
      type: "tool_call",
      callId: call.id || randomUUID(),
      name: call.name,
      input: parseOpenAIArguments(call.args),
    };
  }
  yield { type: "message_done", stopReason, usage };
}

export function parseOpenAIArguments(raw: string): unknown {
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { _raw: raw };
  }
}

export function toOpenAICompatibleMessages(
  system: string,
  messages: ProviderMessage[],
): OpenAICompatibleMessage[] {
  const out: OpenAICompatibleMessage[] = [{ role: "system", content: system }];
  for (const message of messages) {
    if (message.role === "assistant") {
      const text = textOf(message.content);
      const calls = message.content.filter(
        (block): block is Extract<ContentBlock, { type: "tool_call" }> =>
          block.type === "tool_call",
      );
      if (calls.length > 0) {
        out.push({
          role: "assistant",
          content: text.length > 0 ? text : null,
          tool_calls: calls.map((call) => ({
            id: call.callId,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.input ?? {}),
            },
          })),
        });
      } else if (text.length > 0) {
        out.push({ role: "assistant", content: text });
      }
      continue;
    }

    const text = textOf(message.content);
    if (text.length > 0) out.push({ role: "user", content: text });
    for (const block of message.content) {
      if (block.type === "tool_result") {
        out.push({ role: "tool", tool_call_id: block.callId, content: block.content });
      }
    }
  }
  return out;
}

export function toOpenAICompatibleTools(
  tools: ToolSchema[],
): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }));
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/** Yields the payload of each `data:` line from an SSE stream. */
export async function* readSseData(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of event.split("\n")) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}
