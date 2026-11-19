import type { ModelInfo } from "@jd/contracts";
import {
  OpenAICompatibleProvider,
  parseOpenAIArguments,
  readSseData,
  toOpenAICompatibleMessages,
  toOpenAICompatibleTools,
  type OpenAICompatibleMessage,
} from "./openai-compatible";

const BASE_URL = process.env["OPENROUTER_BASE_URL"] ?? "https://openrouter.ai/api/v1";
const API_URL = `${BASE_URL}/chat/completions`;
const MODELS_URL = `${BASE_URL}/models`;

/** Backwards-compatible aliases for the shared OpenAI-compatible shapes. */
export type OpenRouterMessage = OpenAICompatibleMessage;
export const parseArguments = parseOpenAIArguments;
export const toOpenRouterMessages = toOpenAICompatibleMessages;
export const toOpenRouterTools = toOpenAICompatibleTools;
export { readSseData };

/**
 * OpenRouter adapter (OpenAI-compatible chat completions with streaming
 * and tool calls). Any tool-capable model slug works, e.g.
 * `anthropic/claude-sonnet-5.5`.
 */
export class OpenRouterProvider extends OpenAICompatibleProvider {
  private cache: { at: number; models: ModelInfo[] } | null = null;

  constructor() {
    super({ name: "openrouter", apiUrl: API_URL });
  }

  override async listModels(): Promise<ModelInfo[]> {
    if (this.cache && Date.now() - this.cache.at < 5 * 60_000) return this.cache.models;
    const models = await fetchOpenRouterModels();
    this.cache = { at: Date.now(), models };
    return models;
  }

  override priceFor(model: string): { inputPerMTok: number; outputPerMTok: number } | null {
    const info = this.cache?.models.find((candidate) => candidate.id === model);
    if (!info || info.inputPricePerMTok === null || info.outputPricePerMTok === null) return null;
    return { inputPerMTok: info.inputPricePerMTok, outputPerMTok: info.outputPricePerMTok };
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
