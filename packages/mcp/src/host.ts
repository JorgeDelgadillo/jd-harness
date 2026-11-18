import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  McpServerConfig,
  McpServerStatus,
  Tool,
  ToolResult,
} from "@jd/contracts";

/** Minimal client surface the host needs (test seam). */
export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolDescriptor[] }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<McpCallResult>;
  close(): Promise<void>;
}

export interface McpToolDescriptor {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface McpCallResult {
  content?: Array<{ type: string; text?: string | undefined }> | undefined;
  isError?: boolean | undefined;
}

export interface ClientHooks {
  onToolsChanged: (tools: McpToolDescriptor[]) => void;
}

export type ClientFactory = (
  name: string,
  config: McpServerConfig,
  hooks: ClientHooks,
) => Promise<McpClientLike>;

/**
 * Default factory: official SDK v2 client over stdio.
 * `versionNegotiation: auto` probes for the 2026-07-28 stateless era and
 * falls back to the legacy initialize handshake, so both server
 * generations work. `listChanged` keeps the tool catalog live.
 */
export const defaultClientFactory: ClientFactory = async (_name, config, hooks) => {
  const client = new Client(
    { name: "jd-harness", version: "0.1.0" },
    {
      versionNegotiation: { mode: "auto" },
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (!error && tools) hooks.onToolsChanged(tools);
          },
        },
      },
    },
  );

  const parameters: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
  } = { command: config.command, args: config.args ?? [] };
  if (config.env) parameters.env = config.env;
  if (config.cwd) parameters.cwd = config.cwd;

  await client.connect(new StdioClientTransport(parameters));
  return client;
};

export function prefixedName(server: string, tool: string): string {
  return `${server}_${tool}`;
}

export function validateServerConfig(name: string, config: McpServerConfig): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
    throw new Error(`invalid server name "${name}" (use lowercase letters, digits, - and _)`);
  }
  if (typeof config.command !== "string" || config.command.trim().length === 0) {
    throw new Error("server command must not be empty");
  }
  if (config.args !== undefined && !Array.isArray(config.args)) {
    throw new Error("server args must be an array of strings");
  }
}

interface Entry {
  config: McpServerConfig;
  client: McpClientLike | null;
  status: McpServerStatus;
  tools: Map<string, Tool>;
}

export interface McpHostOptions {
  servers?: Record<string, McpServerConfig>;
  factory?: ClientFactory;
  /** Persistence hook: called whenever the server set changes. */
  onServersChange?: (servers: Record<string, McpServerConfig>) => void;
}

/**
 * The MCP host: one client per configured server, tools bridged into the
 * engine's Tool shape under a `<server>_<tool>` prefix. Every bridged
 * tool goes through the same permission gate as native tools (default
 * `ask`, since side effects are unknown).
 */
export class McpHost {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(status: McpServerStatus) => void>();

  constructor(private readonly options: McpHostOptions = {}) {
    for (const [name, config] of Object.entries(options.servers ?? {})) {
      this.entries.set(name, {
        config,
        client: null,
        status: { name, state: "stopped", error: null, toolCount: 0 },
        tools: new Map(),
      });
    }
  }

  onStatus(listener: (status: McpServerStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): McpServerStatus[] {
    return [...this.entries.values()].map((entry) => entry.status);
  }

  configs(): Record<string, McpServerConfig> {
    const out: Record<string, McpServerConfig> = {};
    for (const [name, entry] of this.entries) out[name] = entry.config;
    return out;
  }

  /** Merged, prefixed tools from every connected server. */
  tools(): Map<string, Tool> {
    const merged = new Map<string, Tool>();
    for (const entry of this.entries.values()) {
      for (const [name, tool] of entry.tools) merged.set(name, tool);
    }
    return merged;
  }

  async start(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.connect(name)));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.disconnect(name)));
  }

  async addServer(name: string, config: McpServerConfig): Promise<void> {
    validateServerConfig(name, config);
    if (this.entries.has(name)) {
      throw new Error(`server "${name}" already exists`);
    }
    this.entries.set(name, {
      config,
      client: null,
      status: { name, state: "stopped", error: null, toolCount: 0 },
      tools: new Map(),
    });
    this.persist();
    await this.connect(name);
  }

  async removeServer(name: string): Promise<void> {
    if (!this.entries.has(name)) throw new Error(`unknown server "${name}"`);
    await this.disconnect(name);
    this.entries.delete(name);
    this.persist();
  }

  async restartServer(name: string): Promise<void> {
    if (!this.entries.has(name)) throw new Error(`unknown server "${name}"`);
    await this.disconnect(name);
    await this.connect(name);
  }

  private persist(): void {
    this.options.onServersChange?.(this.configs());
  }

  private setStatus(name: string, patch: Partial<McpServerStatus>): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.status = { ...entry.status, ...patch };
    for (const listener of this.listeners) listener(entry.status);
  }

  private async connect(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    this.setStatus(name, { state: "starting", error: null });

    const factory = this.options.factory ?? defaultClientFactory;
    try {
      const client = await factory(name, entry.config, {
        onToolsChanged: (tools) => this.applyTools(name, client, tools),
      });
      const { tools } = await client.listTools();
      entry.client = client;
      this.setStatus(name, { state: "connected", error: null });
      this.applyTools(name, client, tools);
    } catch (err) {
      entry.client = null;
      entry.tools = new Map();
      this.setStatus(name, {
        state: "failed",
        error: errorMessage(err),
        toolCount: 0,
      });
    }
  }

  private applyTools(name: string, client: McpClientLike, tools: McpToolDescriptor[]): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.tools = new Map(
      tools.map((descriptor) => [
        prefixedName(name, descriptor.name),
        this.bridge(name, descriptor, client),
      ]),
    );
    this.setStatus(name, { toolCount: entry.tools.size });
  }

  private bridge(server: string, descriptor: McpToolDescriptor, client: McpClientLike): Tool {
    return {
      name: prefixedName(server, descriptor.name),
      description:
        descriptor.description ?? `MCP tool "${descriptor.name}" from server "${server}"`,
      inputSchema: descriptor.inputSchema ?? { type: "object" },
      execute: async (input): Promise<ToolResult> => {
        try {
          const result = await client.callTool({ name: descriptor.name, arguments: input });
          const text = (result.content ?? [])
            .map((block) =>
              block.type === "text" ? (block.text ?? "") : `[${block.type} content omitted]`,
            )
            .join("\n");
          return {
            content: text.length > 0 ? text : "(empty result)",
            isError: result.isError === true,
          };
        } catch (err) {
          return { content: `MCP call failed: ${errorMessage(err)}`, isError: true };
        }
      },
    };
  }

  private async disconnect(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    if (entry.client) {
      try {
        await entry.client.close();
      } catch {
        // best-effort teardown
      }
    }
    entry.client = null;
    entry.tools = new Map();
    this.setStatus(name, { state: "stopped", toolCount: 0, error: null });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
