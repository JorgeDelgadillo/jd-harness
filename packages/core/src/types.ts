/** Execution context handed to every tool invocation. */
export type { Tool, ToolContext, ToolResult } from "@jd/contracts";

/** Secret material is always fetched through a provider, never stored by the engine. */
export interface SecretsProvider {
  get(key: string): Promise<string | null>;
}

export class MemorySecrets implements SecretsProvider {
  private readonly map = new Map<string, string>();

  constructor(entries: Array<[string, string]> = []) {
    for (const [key, value] of entries) this.map.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.map.set(key, value);
  }
}

/** Engine failures carry a stable machine-readable code. */
export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}
