import type { ModelInfo } from "@jd/contracts";
import { OpenAICompatibleProvider } from "./openai-compatible";
import type { ModelPrice } from "./types";

const BASE_URL = process.env["OLLAMA_BASE_URL"] ?? "http://127.0.0.1:11434";
const API_URL = `${BASE_URL}/v1/chat/completions`;
const TAGS_URL = `${BASE_URL}/api/tags`;

/**
 * Local Ollama adapter. Uses Ollama's OpenAI-compatible endpoint and
 * needs no API key; pricing is zero because inference is local.
 */
export class OllamaProvider extends OpenAICompatibleProvider {
  constructor() {
    super({
      name: "ollama",
      apiUrl: API_URL,
      requiresApiKey: false,
      includeUsageOption: false,
    });
  }

  override async listModels(): Promise<ModelInfo[]> {
    try {
      const response = await fetch(TAGS_URL);
      if (!response.ok) throw new Error(`Ollama tags request failed: HTTP ${response.status}`);
      const payload = (await response.json()) as {
        models?: Array<{ name: string; model?: string }>;
      };
      return (payload.models ?? [])
        .map((model) => model.model ?? model.name)
        .filter((name): name is string => typeof name === "string" && name.length > 0)
        .sort()
        .map((id) => ({
          id,
          name: id,
          contextLength: null,
          inputPricePerMTok: 0,
          outputPricePerMTok: 0,
        }));
    } catch {
      return [];
    }
  }

  override priceFor(_model: string): ModelPrice {
    return { inputPerMTok: 0, outputPerMTok: 0 };
  }
}
