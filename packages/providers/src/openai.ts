import type { ModelInfo } from "@jd/contracts";
import { OpenAICompatibleProvider } from "./openai-compatible";
import type { ModelPrice } from "./types";

const BASE_URL = process.env["OPENAI_BASE_URL"] ?? "https://api.openai.com/v1";
const API_URL = `${BASE_URL}/chat/completions`;
const MODELS_URL = `${BASE_URL}/models`;

/**
 * Approximate list prices in USD per million tokens. Update alongside
 * model releases; unknown ids are reported without a cost.
 */
const PRICES: Record<string, ModelPrice> = {
  "gpt-5": { inputPerMTok: 1.25, outputPerMTok: 10 },
  "gpt-5-mini": { inputPerMTok: 0.25, outputPerMTok: 2 },
  "gpt-5-nano": { inputPerMTok: 0.05, outputPerMTok: 0.4 },
  "gpt-4.1": { inputPerMTok: 2, outputPerMTok: 8 },
  "gpt-4.1-mini": { inputPerMTok: 0.4, outputPerMTok: 1.6 },
  "gpt-4.1-nano": { inputPerMTok: 0.1, outputPerMTok: 0.4 },
  "o4-mini": { inputPerMTok: 1.1, outputPerMTok: 4.4 },
  "o3": { inputPerMTok: 2, outputPerMTok: 8 },
  "o3-mini": { inputPerMTok: 1.1, outputPerMTok: 4.4 },
};

export class OpenAIProvider extends OpenAICompatibleProvider {
  constructor() {
    super({ name: "openai", apiUrl: API_URL });
  }

  override async listModels(apiKey?: string): Promise<ModelInfo[]> {
    try {
      const response = await fetch(MODELS_URL, {
        headers: { authorization: `Bearer ${apiKey ?? process.env["OPENAI_API_KEY"] ?? ""}` },
      });
      if (!response.ok) {
        throw new Error(`OpenAI models request failed: HTTP ${response.status}`);
      }
      const payload = (await response.json()) as {
        data?: Array<{ id: string; created?: number }>;
      };
      return (payload.data ?? [])
        .map((model) => model.id)
        .filter(isChatModel)
        .sort()
        .map((id) => ({
          id,
          name: id,
          contextLength: null,
          inputPricePerMTok: PRICES[id]?.inputPerMTok ?? null,
          outputPricePerMTok: PRICES[id]?.outputPerMTok ?? null,
        }));
    } catch {
      // The list is a convenience; a configured model still works.
      return Object.entries(PRICES).map(([id, price]) => ({
        id,
        name: id,
        contextLength: null,
        inputPricePerMTok: price.inputPerMTok,
        outputPricePerMTok: price.outputPerMTok,
      }));
    }
  }

  override priceFor(model: string): ModelPrice | null {
    return PRICES[model] ?? null;
  }
}

function isChatModel(id: string): boolean {
  if (/embedding|audio|tts|whisper|dall-e|image|moderation|realtime|transcribe/i.test(id)) {
    return false;
  }
  return /^(gpt-|chatgpt-|o[1-9])/.test(id);
}
