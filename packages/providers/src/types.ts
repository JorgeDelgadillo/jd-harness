import type { ContentBlock, ModelInfo, Usage } from "@jd/contracts";

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ProviderMessage {
  role: "user" | "assistant";
  content: ContentBlock[];
}

export interface ProviderRequest {
  system: string;
  model: string;
  messages: ProviderMessage[];
  tools: ToolSchema[];
  maxTokens: number;
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; callId: string; name: string; input: unknown }
  | { type: "message_done"; stopReason: string; usage: Usage | null };

/** USD per million tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}

/**
 * A streaming LLM provider. Implementations are side-effect free beyond
 * the network call; the engine owns all state and persistence.
 */
export interface LlmProvider {
  readonly name: string;
  /** Defaults to true; local providers (Ollama) set it to false. */
  readonly requiresApiKey?: boolean;
  stream(
    req: ProviderRequest,
    apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent>;
  /** Optional: models this provider can route to (feeds the UI picker). */
  listModels?(apiKey?: string): Promise<ModelInfo[]>;
  /** Optional: known pricing for a model (feeds the usage cost log). */
  priceFor?(model: string): ModelPrice | null;
}
