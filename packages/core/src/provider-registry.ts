import {
  AnthropicProvider,
  GoogleProvider,
  OllamaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  type LlmProvider,
} from "@jd/providers";

export interface ProviderRegistration {
  id: string;
  defaultModel: string;
  secretKey: string;
  create: () => LlmProvider;
}

/**
 * Single registry for native LLM providers.
 * Adding a new provider only requires adding an entry here (plus its
 * adapter in @jd/providers and UI metadata in apps/desktop/src/providers.ts).
 */
export const PROVIDER_REGISTRY = {
  anthropic: {
    id: "anthropic",
    defaultModel: "claude-sonnet-5-5",
    secretKey: "anthropic_api_key",
    create: () => new AnthropicProvider(),
  },
  openrouter: {
    id: "openrouter",
    defaultModel: "anthropic/claude-sonnet-5.5",
    secretKey: "openrouter_api_key",
    create: () => new OpenRouterProvider(),
  },
  openai: {
    id: "openai",
    defaultModel: "gpt-5",
    secretKey: "openai_api_key",
    create: () => new OpenAIProvider(),
  },
  google: {
    id: "google",
    defaultModel: "gemini-2.5-pro",
    secretKey: "google_api_key",
    create: () => new GoogleProvider(),
  },
  ollama: {
    id: "ollama",
    defaultModel: "llama3.3",
    secretKey: "",
    create: () => new OllamaProvider(),
  },
} as const satisfies Record<string, ProviderRegistration>;

export type ProviderId = keyof typeof PROVIDER_REGISTRY;

export function resolveProvider(value: string | undefined): ProviderRegistration & {
  id: ProviderId;
} {
  if (value && Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, value)) {
    return PROVIDER_REGISTRY[value as ProviderId];
  }
  return PROVIDER_REGISTRY.anthropic;
}
