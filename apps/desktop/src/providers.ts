/**
 * Provider options shown in the desktop UI. Kept in the frontend (not in
 * @jd/contracts) because the shared package compiles to CommonJS and the
 * UI must not import runtime values from it — type-only imports are
 * erased, runtime ones are not.
 */
export interface ProviderOption {
  id: string;
  name: string;
  requiresApiKey: boolean;
  /** Keychain entry used by the core, or null for keyless providers. */
  secretKey: string | null;
}

export const PROVIDERS: ProviderOption[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    requiresApiKey: true,
    secretKey: "anthropic_api_key",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    requiresApiKey: true,
    secretKey: "openrouter_api_key",
  },
  { id: "openai", name: "OpenAI", requiresApiKey: true, secretKey: "openai_api_key" },
  { id: "google", name: "Google", requiresApiKey: true, secretKey: "google_api_key" },
  { id: "ollama", name: "Ollama (local)", requiresApiKey: false, secretKey: null },
];

export function providerOption(id: string): ProviderOption | undefined {
  return PROVIDERS.find((provider) => provider.id === id);
}
