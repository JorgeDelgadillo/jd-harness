import { randomUUID } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type ElicitResult,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  isHttpServerConfig,
  isStdioServerConfig,
  mcpTransportOf,
  type McpElicitationAction,
  type McpElicitationRequest,
  type McpElicitationResponse,
  type McpServerConfig,
  type McpServerStatus,
  type McpToolInfo,
  type McpTransport,
  type Tool,
  type ToolResult,
} from "@jd/contracts";
import {
  clearOAuthCredentials,
  InMemorySecretStore,
  KeychainOAuthProvider,
  LoopbackAuthServer,
  openExternal,
  type SecretStore,
} from "./oauth";

/** Minimal client surface the host needs (test seam). */
export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolDescriptor[] }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal },
  ): Promise<McpCallResult>;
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

/** Prompt handed to the UI when a server asks for input mid-call. */
export interface McpElicitationPrompt {
  message: string;
  mode: "form" | "url";
  requestedSchema: Record<string, unknown> | null;
  url: string | null;
  elicitationId: string | null;
}

export interface ElicitationResultLike {
  action: McpElicitationAction;
  content?: Record<string, unknown> | undefined;
}

export interface PendingAuthorization {
  url: string;
  state: string;
  /** Complete the flow with the callback query parameters. */
  finishAuth(params: URLSearchParams): Promise<void>;
}

export interface ClientHooks {
  onToolsChanged: (tools: McpToolDescriptor[]) => void;
  onElicitation: (
    prompt: McpElicitationPrompt,
    signal: AbortSignal,
  ) => Promise<ElicitationResultLike>;
  onAuthorizationRequired: (authorization: PendingAuthorization) => void;
}

export interface ClientFactoryContext {
  secrets: SecretStore;
  oauthRedirectUrl: string | null;
}

export type ClientFactory = (
  name: string,
  config: McpServerConfig,
  hooks: ClientHooks,
  ctx: ClientFactoryContext,
) => Promise<McpClientLike>;

export const DEFAULT_OAUTH_CALLBACK_PORT = 43117;

function createSdkClient(hooks: ClientHooks): Client {
  const client = new Client(
    { name: "jd-harness", version: "0.1.0" },
    {
      capabilities: { elicitation: { form: {}, url: {} } },
      versionNegotiation: { mode: "auto" },
      inputRequired: { maxRounds: 5 },
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            if (!error && tools) hooks.onToolsChanged(tools);
          },
        },
      },
    },
  );

  // The same handler serves 2025-era push elicitation and the 2026-era
  // MRTR auto-fulfilment loop: the SDK calls it, then retries the tool
  // call with the collected inputResponses.
  client.setRequestHandler("elicitation/create", async (request, ctx) => {
    const params = request.params;
    const isUrl = params.mode === "url";
    const result = await hooks.onElicitation(
      {
        message: params.message,
        mode: isUrl ? "url" : "form",
        requestedSchema: isUrl
          ? null
          : ((params.requestedSchema ?? null) as Record<string, unknown> | null),
        url: isUrl ? params.url : null,
        elicitationId: isUrl ? params.elicitationId : null,
      },
      ctx.mcpReq.signal,
    );
    return {
      action: result.action,
      ...(result.content !== undefined ? { content: result.content } : {}),
    } as ElicitResult;
  });

  return client;
}

/**
 * Default factory: official SDK v2 client over stdio or Streamable HTTP.
 * `versionNegotiation: auto` probes for the 2026-07-28 stateless era and
 * falls back to the legacy initialize handshake, so both server
 * generations work. `listChanged` keeps the tool catalog live, and the
 * SDK's response cache honors each server's `ttlMs` hints.
 */
export const defaultClientFactory: ClientFactory = async (name, config, hooks, ctx) => {
  const client = createSdkClient(hooks);

  if (isHttpServerConfig(config)) {
    const options: StreamableHTTPClientTransportOptions = {};
    if (config.headers) options.requestInit = { headers: config.headers };

    let transport: StreamableHTTPClientTransport;
    if (config.auth === "oauth") {
      if (!ctx.oauthRedirectUrl) {
        throw new Error("OAuth callback server is not running");
      }
      const provider: KeychainOAuthProvider = new KeychainOAuthProvider({
        server: name,
        secrets: ctx.secrets,
        redirectUrl: ctx.oauthRedirectUrl,
        ...(config.clientMetadataUrl !== undefined
          ? { clientMetadataUrl: config.clientMetadataUrl }
          : {}),
        onRedirect: (redirect) => {
          hooks.onAuthorizationRequired({
            url: redirect.url,
            state: redirect.state,
            finishAuth: (params) => transport.finishAuth(params),
          });
        },
      });
      options.authProvider = provider;
    }

    transport = new StreamableHTTPClientTransport(new URL(config.url), options);
    await client.connect(transport);
    return client;
  }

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
  // Double underscore keeps the common `a_b` + `c` / `a` + `b_c` cases
  // distinct. A registration-time suffix guards the remaining edge case.
  return `${server}__${tool}`;
}

export function validateServerConfig(name: string, config: McpServerConfig): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
    throw new Error(`invalid server name "${name}" (use lowercase letters, digits, - and _)`);
  }
  if (isHttpServerConfig(config)) {
    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      throw new Error("server url is not a valid URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("server url must use http or https");
    }
    if (config.auth !== undefined && config.auth !== "none" && config.auth !== "oauth") {
      throw new Error('server auth must be "none" or "oauth"');
    }
    if (config.headers !== undefined && typeof config.headers !== "object") {
      throw new Error("server headers must be an object of strings");
    }
    if (config.clientMetadataUrl !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(config.clientMetadataUrl);
      } catch {
        throw new Error("clientMetadataUrl must be a valid HTTPS URL");
      }
      if (parsed.protocol !== "https:" || parsed.pathname === "/") {
        throw new Error("clientMetadataUrl must be a valid HTTPS URL with a non-root path");
      }
    }
    return;
  }
  if (!isStdioServerConfig(config)) {
    throw new Error("server config must have either a command (stdio) or a url (http)");
  }
  if (typeof config.command !== "string" || config.command.trim().length === 0) {
    throw new Error("server command must not be empty");
  }
  if (config.args !== undefined && !Array.isArray(config.args)) {
    throw new Error("server args must be an array of strings");
  }
}

interface PendingElicitation {
  server: string;
  resolve: (result: ElicitationResultLike) => void;
  timer: NodeJS.Timeout;
}

interface Entry {
  config: McpServerConfig;
  transport: McpTransport;
  client: McpClientLike | null;
  status: McpServerStatus;
  tools: Map<string, Tool>;
  /** Prefixed tool name -> original MCP server tool name. */
  rawToolNames: Map<string, string>;
  pendingAuth: PendingAuthorization | null;
}

export interface McpHostOptions {
  servers?: Record<string, McpServerConfig>;
  factory?: ClientFactory;
  secrets?: SecretStore;
  /** Persistence hook: called whenever the server set changes. */
  onServersChange?: (servers: Record<string, McpServerConfig>) => void;
  /** Loopback redirect port for OAuth (must match the CIMD document, if used). */
  oauthCallbackPort?: number;
  /** How long a browser authorization may take. */
  oauthTimeoutMs?: number;
}

/**
 * The MCP host: one client per configured server, tools bridged into the
 * engine's Tool shape under a `<server>_<tool>` prefix. Every bridged
 * tool goes through the same permission gate as native tools (default
 * `ask`, since side effects are unknown).
 */
export class McpHost {
  private readonly entries = new Map<string, Entry>();
  private readonly statusListeners = new Set<(status: McpServerStatus) => void>();
  private readonly elicitationListeners = new Set<(request: McpElicitationRequest) => void>();
  private readonly elicitationResolved = new Set<(requestId: string) => void>();
  private readonly elicitationWaiters = new Map<string, PendingElicitation>();
  private readonly secrets: SecretStore;
  private oauthServer: LoopbackAuthServer | null = null;

  constructor(private readonly options: McpHostOptions = {}) {
    this.secrets = options.secrets ?? new InMemorySecretStore();
    for (const [name, config] of Object.entries(options.servers ?? {})) {
      this.entries.set(name, this.newEntry(name, config));
    }
  }

  onStatus(listener: (status: McpServerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onElicitation(listener: (request: McpElicitationRequest) => void): () => void {
    this.elicitationListeners.add(listener);
    return () => {
      this.elicitationListeners.delete(listener);
    };
  }

  onElicitationResolved(listener: (requestId: string) => void): () => void {
    this.elicitationResolved.add(listener);
    return () => {
      this.elicitationResolved.delete(listener);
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

  /** Prefixed tools belonging to a single configured server. */
  toolsForServer(server: string): Map<string, Tool> {
    const entry = this.entries.get(server);
    return entry ? new Map(entry.tools) : new Map();
  }

  /**
   * Non-conversation catalog of available MCP tools across all servers
   * (or one server), used for on-demand session disclosure.
   */
  catalog(server?: string): McpToolInfo[] {
    const items: McpToolInfo[] = [];
    for (const [serverName, entry] of this.entries) {
      if (server !== undefined && serverName !== server) continue;
      for (const [prefixedName, tool] of entry.tools) {
        items.push({
          server: serverName,
          name: entry.rawToolNames.get(prefixedName) ?? prefixedName,
          prefixedName,
          description: tool.description,
        });
      }
    }
    return items;
  }

  async start(): Promise<void> {
    if (this.needsOAuthServer()) {
      try {
        await this.ensureOAuthServer();
      } catch (err) {
        for (const [name, entry] of this.entries) {
          if (isHttpServerConfig(entry.config) && entry.config.auth === "oauth") {
            this.setStatus(name, {
              state: "failed",
              error: `OAuth callback server failed: ${errorMessage(err)}`,
              authUrl: null,
            });
          }
        }
      }
    }
    await Promise.all(
      [...this.entries]
        .filter(([, entry]) => entry.status.state !== "failed")
        .map(([name]) => this.connect(name)),
    );
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.disconnect(name)));
    await this.oauthServer?.stop();
    this.oauthServer = null;
  }

  async addServer(name: string, config: McpServerConfig): Promise<void> {
    validateServerConfig(name, config);
    if (this.entries.has(name)) {
      throw new Error(`server "${name}" already exists`);
    }
    this.entries.set(name, this.newEntry(name, config));
    this.persist();
    await this.connect(name);
  }

  async removeServer(name: string): Promise<void> {
    if (!this.entries.has(name)) throw new Error(`unknown server "${name}"`);
    await this.disconnect(name);
    this.entries.delete(name);
    this.persist();
    try {
      await clearOAuthCredentials(this.secrets, name);
    } catch {
      // best effort: a missing keychain entry is not an error
    }
  }

  async restartServer(name: string): Promise<void> {
    if (!this.entries.has(name)) throw new Error(`unknown server "${name}"`);
    await this.disconnect(name);
    await this.connect(name);
  }

  /**
   * Start (or resume) the interactive OAuth flow for a server. Returns
   * immediately: progress is reported through status events, and the
   * browser opens as part of the flow.
   */
  authorizeServer(name: string): void {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`unknown server "${name}"`);
    if (!isHttpServerConfig(entry.config) || entry.config.auth !== "oauth") {
      throw new Error(`server "${name}" does not use OAuth`);
    }
    void this.runAuthorization(name).catch((err) => {
      this.setStatus(name, {
        state: "failed",
        error: errorMessage(err),
        authUrl: null,
      });
    });
  }

  respondElicitation(params: McpElicitationResponse): void {
    const waiter = this.elicitationWaiters.get(params.requestId);
    if (!waiter) {
      throw new Error(`unknown elicitation request: ${params.requestId}`);
    }
    waiter.resolve({
      action: params.action,
      ...(params.content !== undefined ? { content: params.content } : {}),
    });
  }

  private newEntry(name: string, config: McpServerConfig): Entry {
    return {
      config,
      transport: mcpTransportOf(config),
      client: null,
      status: {
        name,
        transport: mcpTransportOf(config),
        state: "stopped",
        error: null,
        toolCount: 0,
        authUrl: null,
      },
      tools: new Map(),
      rawToolNames: new Map(),
      pendingAuth: null,
    };
  }

  private needsOAuthServer(): boolean {
    return [...this.entries.values()].some(
      (entry) => isHttpServerConfig(entry.config) && entry.config.auth === "oauth",
    );
  }

  private async ensureOAuthServer(): Promise<LoopbackAuthServer> {
    if (!this.oauthServer) {
      this.oauthServer = new LoopbackAuthServer({
        port: this.options.oauthCallbackPort ?? DEFAULT_OAUTH_CALLBACK_PORT,
        ...(this.options.oauthTimeoutMs !== undefined
          ? { timeoutMs: this.options.oauthTimeoutMs }
          : {}),
      });
    }
    await this.oauthServer.start();
    return this.oauthServer;
  }

  private async runAuthorization(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`unknown server "${name}"`);

    if (!entry.pendingAuth) {
      await this.connect(name);
      if (entry.status.state === "connected") return;
    }

    const pending = entry.pendingAuth;
    if (!pending) {
      throw new Error(entry.status.error ?? "Authorization could not be started");
    }

    const callbackServer = await this.ensureOAuthServer();
    const waiting = callbackServer.waitFor(pending.state);
    openExternal(pending.url);
    const params = await waiting;

    await pending.finishAuth(params);
    entry.pendingAuth = null;
    await this.connect(name);
  }

  private persist(): void {
    this.options.onServersChange?.(this.configs());
  }

  private setStatus(name: string, patch: Partial<McpServerStatus>): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    entry.status = { ...entry.status, ...patch };
    for (const listener of this.statusListeners) listener(entry.status);
  }

  private async connect(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    this.setStatus(name, { state: "starting", error: null, authUrl: null });
    entry.pendingAuth = null;
    let client: McpClientLike | null = null;

    try {
      const redirectUrl =
        isHttpServerConfig(entry.config) && entry.config.auth === "oauth"
          ? (await this.ensureOAuthServer()).callbackUrl
          : null;
      if (isHttpServerConfig(entry.config) && entry.config.auth === "oauth" && !redirectUrl) {
        throw new Error("OAuth callback server did not start");
      }

      const factory = this.options.factory ?? defaultClientFactory;
      client = await factory(
        name,
        entry.config,
        {
          onToolsChanged: (tools) => {
            if (client) this.applyTools(name, client, tools);
          },
          onElicitation: (prompt, signal) => this.requestElicitation(name, prompt, signal),
          onAuthorizationRequired: (authorization) => {
            entry.pendingAuth = authorization;
            this.setStatus(name, {
              state: "auth_required",
              authUrl: authorization.url,
              error: null,
            });
          },
        },
        { secrets: this.secrets, oauthRedirectUrl: redirectUrl },
      );

      const { tools } = await client.listTools();
      entry.client = client;
      entry.pendingAuth = null;
      this.setStatus(name, { state: "connected", error: null, authUrl: null });
      this.applyTools(name, client, tools);
    } catch (err) {
      if (client) {
        await client.close().catch(() => undefined);
      }
      entry.client = null;
      entry.tools = new Map();
      entry.rawToolNames = new Map();
      const pending = entry.pendingAuth as PendingAuthorization | null;
      if (pending) {
        this.setStatus(name, {
          state: "auth_required",
          error: null,
          authUrl: pending.url,
          toolCount: 0,
        });
        return;
      }
      if (err instanceof UnauthorizedError) {
        this.setStatus(name, {
          state: "auth_required",
          error: "Authorization required",
          authUrl: null,
          toolCount: 0,
        });
        return;
      }
      this.setStatus(name, {
        state: "failed",
        error: errorMessage(err),
        toolCount: 0,
        authUrl: null,
      });
    }
  }

  private applyTools(name: string, client: McpClientLike, tools: McpToolDescriptor[]): void {
    const entry = this.entries.get(name);
    if (!entry) return;
    const bridged = new Map<string, Tool>();
    const rawNames = new Map<string, string>();
    for (const descriptor of tools) {
      const toolName = this.uniqueToolName(name, descriptor.name);
      bridged.set(toolName, this.bridge(name, descriptor, client, toolName));
      rawNames.set(toolName, descriptor.name);
    }
    entry.tools = bridged;
    entry.rawToolNames = rawNames;
    this.setStatus(name, { toolCount: entry.tools.size });
  }

  /** Avoid cross-server collisions even for names containing the separator. */
  private uniqueToolName(server: string, tool: string): string {
    const base = prefixedName(server, tool);
    let candidate = base;
    let suffix = 2;
    while (
      [...this.entries.entries()].some(
        ([entryName, entry]) => entryName !== server && entry.tools.has(candidate),
      )
    ) {
      candidate = `${base}__${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  private bridge(
    server: string,
    descriptor: McpToolDescriptor,
    client: McpClientLike,
    toolName: string,
  ): Tool {
    return {
      name: toolName,
      description:
        descriptor.description ?? `MCP tool "${descriptor.name}" from server "${server}"`,
      inputSchema: descriptor.inputSchema ?? { type: "object" },
      execute: async (input, ctx): Promise<ToolResult> => {
        if (ctx.signal.aborted) {
          return { content: "MCP call cancelled", isError: true };
        }
        try {
          const result = await client.callTool(
            { name: descriptor.name, arguments: input },
            { signal: ctx.signal },
          );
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
          if (ctx.signal.aborted) {
            return { content: "MCP call cancelled", isError: true };
          }
          return { content: `MCP call failed: ${errorMessage(err)}`, isError: true };
        }
      },
    };
  }

  private requestElicitation(
    server: string,
    prompt: McpElicitationPrompt,
    signal: AbortSignal,
  ): Promise<ElicitationResultLike> {
    const requestId = randomUUID();
    const request: McpElicitationRequest = {
      requestId,
      server,
      message: prompt.message,
      mode: prompt.mode,
      requestedSchema: prompt.requestedSchema,
      url: prompt.url,
      elicitationId: prompt.elicitationId,
    };

    return new Promise<ElicitationResultLike>((resolve) => {
      const finish = (result: ElicitationResultLike) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.elicitationWaiters.delete(requestId);
        resolve(result);
        for (const listener of this.elicitationResolved) listener(requestId);
      };
      const onAbort = () => finish({ action: "cancel" });
      const timer = setTimeout(() => finish({ action: "cancel" }), 10 * 60_000);

      this.elicitationWaiters.set(requestId, {
        server,
        resolve: (result) => finish(result),
        timer,
      });
      signal.addEventListener("abort", onAbort, { once: true });

      for (const listener of this.elicitationListeners) listener(request);
    });
  }

  private cancelElicitations(server: string): void {
    for (const [requestId, waiter] of this.elicitationWaiters) {
      if (waiter.server !== server) continue;
      clearTimeout(waiter.timer);
      this.elicitationWaiters.delete(requestId);
      waiter.resolve({ action: "cancel" });
    }
  }

  private async disconnect(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) return;
    if (entry.pendingAuth) {
      this.oauthServer?.cancel(entry.pendingAuth.state);
      entry.pendingAuth = null;
    }
    this.cancelElicitations(name);
    if (entry.client) {
      try {
        await entry.client.close();
      } catch {
        // best-effort teardown
      }
    }
    entry.client = null;
    entry.tools = new Map();
    entry.rawToolNames = new Map();
    this.setStatus(name, { state: "stopped", toolCount: 0, error: null, authUrl: null });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
