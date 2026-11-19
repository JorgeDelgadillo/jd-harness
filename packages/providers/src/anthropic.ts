import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  ModelInfo,
  Usage,
} from "@jd/contracts";
import type { LlmProvider, ProviderMessage, ProviderRequest, ProviderEvent } from "./types";

/** Static list for the UI picker; update alongside model releases. */
export const ANTHROPIC_MODELS: ModelInfo[] = [
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    contextLength: 1_000_000,
    inputPricePerMTok: 2,
    outputPricePerMTok: 10,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    contextLength: 1_000_000,
    inputPricePerMTok: 4,
    outputPricePerMTok: 20,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    contextLength: 1_000_000,
    inputPricePerMTok: 0.1,
    outputPricePerMTok: 0.5,
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    contextLength: 1_000_000,
    inputPricePerMTok: 8,
    outputPricePerMTok: 40,
  },
];

/**
 * Anthropic Messages API adapter (streaming).
 *
 * Notes on the 5.x model generation: thinking is adaptive and always on;
 * thinking blocks are ignored here (only text and tool_use surface),
 * and no sampling parameters are set.
 */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";

  priceFor(model: string): { inputPerMTok: number; outputPerMTok: number } | null {
    const info = ANTHROPIC_MODELS.find((candidate) => candidate.id === model);
    if (!info || info.inputPricePerMTok === null || info.outputPricePerMTok === null) return null;
    return { inputPerMTok: info.inputPricePerMTok, outputPerMTok: info.outputPricePerMTok };
  }

  async *stream(
    req: ProviderRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const client = new Anthropic({ apiKey });

    const stream = client.messages.stream(
      {
        model: req.model,
        system: req.system,
        max_tokens: req.maxTokens,
        messages: toAnthropicMessages(req.messages),
        tools: req.tools as Anthropic.Tool[],
      },
      { signal },
    );

    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text_delta", text: event.delta.text };
      }
    }

    const final = await stream.finalMessage();
    for (const block of final.content) {
      if (block.type === "tool_use") {
        yield { type: "tool_call", callId: block.id, name: block.name, input: block.input };
      }
    }
    yield {
      type: "message_done",
      stopReason: final.stop_reason ?? "end_turn",
      usage: toUsage(final.usage),
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return ANTHROPIC_MODELS;
  }
}

export function toUsage(
  usage: { input_tokens: number; output_tokens: number } | undefined,
): Usage | null {
  if (!usage) return null;
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
}

/**
 * Maps engine messages to the Anthropic wire format. Consecutive
 * same-role messages are merged (required for tool_result placement:
 * results must ride in a user message that follows the assistant turn
 * that requested the calls).
 */
export function toAnthropicMessages(messages: ProviderMessage[]): Anthropic.MessageParam[] {
  // Local accumulator shape: the wire type also allows plain strings
  // for content; we always emit block arrays.
  const out: Array<{ role: "user" | "assistant"; content: Anthropic.ContentBlockParam[] }> = [];
  for (const message of messages) {
    const blocks = message.content.map(toAnthropicBlock);
    const last = out[out.length - 1];
    if (last && last.role === message.role) {
      last.content.push(...blocks);
    } else {
      out.push({ role: message.role, content: blocks });
    }
  }
  return out;
}

function toAnthropicBlock(block: ContentBlock): Anthropic.ContentBlockParam {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "tool_call":
      return {
        type: "tool_use",
        id: block.callId,
        name: block.name,
        input: (block.input ?? {}) as Anthropic.Tool.InputSchema,
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.callId,
        content: block.content,
      };
  }
}
