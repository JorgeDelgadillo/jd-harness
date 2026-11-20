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
}

export const PROVIDERS: ProviderOption[] = [
  { id: "anthropic", name: "Anthropic", requiresApiKey: true },
  { id: "openrouter", name: "OpenRouter", requiresApiKey: true },
  { id: "openai", name: "OpenAI", requiresApiKey: true },
  { id: "google", name: "Google", requiresApiKey: true },
  { id: "ollama", name: "Ollama (local)", requiresApiKey: false },
];
