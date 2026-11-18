import { randomUUID } from "node:crypto";
import type { ContentBlock, ModelInfo, Usage } from "@jd/contracts";
import type {
  LlmProvider,
  ProviderEvent,
  ProviderMessage,
  ProviderRequest,
  ToolSchema,
} from "./types";

const API_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODELS_URL = "https://openrouter.ai/api/v1/models";

export interface OpenRouterMessage {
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

/**
 * OpenRouter adapter (OpenAI-compatible chat completions with streaming
 * and tool calls). Any tool-capable model slug works, e.g.
 * `anthropic/claude-sonnet-5.5`.
 */
export class OpenRouterProvider implements LlmProvider {
  readonly name = "openrouter";

  async *stream(
    req: ProviderRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const response = await fetch(API_URL, {
      method: "POST",
      signal: signal ?? null,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "http-referer": "https://github.com/JorgeDelgadillo/jd-harness",
        "x-title": "jd-harness",
      },
      body: JSON.stringify({
        model: req.model,
        messages: toOpenRouterMessages(req.system, req.messages),
        tools: toOpenRouterTools(req.tools),
        max_tokens: req.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `OpenRouter request failed: HTTP ${response.status} ${body.slice(0, 500)}`,
      );
    }
    if (!response.body) {
      throw new Error("OpenRouter response has no body");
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
        throw new Error(chunk.error.message ?? "OpenRouter stream error");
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
        input: parseArguments(call.args),
      };
    }
    yield { type: "message_done", stopReason, usage };
  }

  async listModels(): Promise<ModelInfo[]> {
    return fetchOpenRouterModels();
  }
}

interface RawOpenRouterModel {
  id: string;
  name?: string;
  supported_parameters?: string[];
  context_length?: number;
  pricing?: { prompt?: string; completion?: string };
}

/** Keeps tool-capable models and converts per-token prices to per-MTok. */
export function toModelInfo(raw: RawOpenRouterModel): ModelInfo | null {
  if (!(raw.supported_parameters ?? []).includes("tools")) return null;
  const prompt = raw.pricing?.prompt != null ? Number(raw.pricing.prompt) * 1_000_000 : null;
  const completion =
    raw.pricing?.completion != null ? Number(raw.pricing.completion) * 1_000_000 : null;
  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    contextLength: raw.context_length ?? null,
    inputPricePerMTok: prompt !== null && Number.isFinite(prompt) ? round4(prompt) : null,
    outputPricePerMTok:
      completion !== null && Number.isFinite(completion) ? round4(completion) : null,
  };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export async function fetchOpenRouterModels(): Promise<ModelInfo[]> {
  const response = await fetch(MODELS_URL);
  if (!response.ok) {
    throw new Error(`OpenRouter models request failed: HTTP ${response.status}`);
  }
  const payload = (await response.json()) as { data?: RawOpenRouterModel[] };
  return (payload.data ?? [])
    .map(toModelInfo)
    .filter((model): model is ModelInfo => model !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function parseArguments(raw: string): unknown {  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { _raw: raw };
  }
}

export function toOpenRouterMessages(
  system: string,
  messages: ProviderMessage[],
): OpenRouterMessage[] {
  const out: OpenRouterMessage[] = [{ role: "system", content: system }];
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

function textOf(content: ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function toOpenRouterTools(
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
