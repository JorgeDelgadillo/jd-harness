import { randomUUID } from "node:crypto";
import type { ContentBlock, ModelInfo, Usage } from "@jd/contracts";
import type {
  LlmProvider,
  ModelPrice,
  ProviderEvent,
  ProviderMessage,
  ProviderRequest,
} from "./types";
import { readSseData } from "./openai-compatible";

const BASE_URL =
  process.env["GOOGLE_BASE_URL"] ?? "https://generativelanguage.googleapis.com/v1beta";

/** Approximate list prices in USD per million tokens. */
const PRICES: Record<string, ModelPrice> = {
  "gemini-2.5-pro": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gemini-2.5-flash": { inputPerMTok: 0.3, outputPerMTok: 2.5 },
  "gemini-2.5-flash-lite": { inputPerMTok: 0.1, outputPerMTok: 0.4 },
};

interface GooglePart {
  text?: string;
  functionCall?: { name: string; args?: unknown };
  functionResponse?: { name: string; response?: unknown };
}

interface GoogleContent {
  role: "user" | "model";
  parts: GooglePart[];
}

interface GoogleChunk {
  candidates?: Array<{
    content?: { parts?: GooglePart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: { message?: string; status?: string };
}

/**
 * Google Gemini adapter (generateContent streaming with function calls).
 * System instructions and tool declarations map onto Gemini's native
 * shapes; tool results become functionResponse parts.
 */
export class GoogleProvider implements LlmProvider {
  readonly name = "google";

  async *stream(
    req: ProviderRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const model = req.model.replace(/^models\//, "");
    const url = `${BASE_URL}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const response = await fetch(url, {
      method: "POST",
      signal: signal ?? null,
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.system }] },
        contents: toGoogleContents(req.messages),
        tools:
          req.tools.length > 0
            ? [{ functionDeclarations: req.tools.map(toDeclaration) }]
            : undefined,
        generationConfig: { maxOutputTokens: req.maxTokens },
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Google request failed: HTTP ${response.status} ${body.slice(0, 500)}`);
    }
    if (!response.body) {
      throw new Error("Google response has no body");
    }

    let usage: Usage | null = null;
    let stopReason = "end_turn";
    const seenCalls = new Set<string>();

    for await (const payload of readSseData(response.body)) {
      if (payload === "[DONE]") break;
      let chunk: GoogleChunk;
      try {
        chunk = JSON.parse(payload) as GoogleChunk;
      } catch {
        continue;
      }
      if (chunk.error) {
        throw new Error(chunk.error.message ?? "Google stream error");
      }
      if (chunk.usageMetadata) {
        usage = {
          inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
          outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
        };
      }
      const candidate = chunk.candidates?.[0];
      if (!candidate) continue;
      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === "string" && part.text.length > 0) {
          yield { type: "text_delta", text: part.text };
        }
        if (part.functionCall) {
          const key = `${part.functionCall.name}:${JSON.stringify(part.functionCall.args ?? {})}`;
          if (seenCalls.has(key)) continue;
          seenCalls.add(key);
          yield {
            type: "tool_call",
            callId: randomUUID(),
            name: part.functionCall.name,
            input: part.functionCall.args ?? {},
          };
        }
      }
      if (candidate.finishReason) {
        stopReason =
          candidate.finishReason === "MAX_TOKENS"
            ? "max_tokens"
            : candidate.finishReason === "SAFETY"
              ? "safety"
              : "end_turn";
      }
    }

    yield { type: "message_done", stopReason, usage };
  }

  async listModels(apiKey?: string): Promise<ModelInfo[]> {
    try {
      const response = await fetch(`${BASE_URL}/models?pageSize=1000`, {
        headers: { "x-goog-api-key": apiKey ?? "" },
      });
      if (!response.ok) {
        throw new Error(`Google models request failed: HTTP ${response.status}`);
      }
      const payload = (await response.json()) as {
        models?: Array<{
          name: string;
          displayName?: string;
          inputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      return (payload.models ?? [])
        .filter((model) => (model.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((model) => {
          const id = model.name.replace(/^models\//, "");
          return {
            id,
            name: model.displayName ?? id,
            contextLength: model.inputTokenLimit ?? null,
            inputPricePerMTok: PRICES[id]?.inputPerMTok ?? null,
            outputPricePerMTok: PRICES[id]?.outputPerMTok ?? null,
          };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
    } catch {
      return Object.entries(PRICES).map(([id, price]) => ({
        id,
        name: id,
        contextLength: null,
        inputPricePerMTok: price.inputPerMTok,
        outputPricePerMTok: price.outputPerMTok,
      }));
    }
  }

  priceFor(model: string): ModelPrice | null {
    return PRICES[model.replace(/^models\//, "")] ?? null;
  }
}

function toDeclaration(tool: ProviderRequest["tools"][number]): {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.input_schema,
  };
}

export function toGoogleContents(messages: ProviderMessage[]): GoogleContent[] {
  const callNames = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_call") callNames.set(block.callId, block.name);
    }
  }

  const contents: GoogleContent[] = [];
  const push = (role: GoogleContent["role"], parts: GooglePart[]) => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      const parts: GooglePart[] = [];
      const text = textOf(message.content);
      if (text.length > 0) parts.push({ text });
      for (const block of message.content) {
        if (block.type === "tool_call") {
          parts.push({ functionCall: { name: block.name, args: block.input ?? {} } });
        }
      }
      push("model", parts);
      continue;
    }

    const parts: GooglePart[] = [];
    const text = textOf(message.content);
    if (text.length > 0) parts.push({ text });
    for (const block of message.content) {
      if (block.type === "tool_result") {
        parts.push({
          functionResponse: {
            name: callNames.get(block.callId) ?? "tool",
            response: { content: block.content, isError: block.isError },
          },
        });
      }
    }
    push("user", parts);
  }

  return contents;
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}
