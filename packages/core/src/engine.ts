import {
  CORE_VERSION,
  type ContentBlock,
  type CoreEvent,
  type CoreEventMap,
  type CoreEventName,
  type CoreRequestMap,
  type Message,
  type ModelInfo,
  type McpElicitationRequest,
  type McpElicitationResponse,
  type McpServerConfig,
  type McpServerStatus,
  type PermissionRequest,
  type Session,
  type SessionUsage,
  type ToolCallInfo,
  type ToolResultBlock,
  type Usage,
} from "@jd/contracts";
import type { LlmProvider, ProviderRequest } from "@jd/providers";
import type { McpHost } from "@jd/mcp";
import type { Storage } from "@jd/storage";
import { buildProviderMessages, buildSystemPrompt, toToolSchemas } from "./context";
import { buildRememberRule, PermissionEngine } from "./permissions";
import { EngineError, type SecretsProvider, type Tool } from "./types";
import { errorMessage, firstLine, newId, truncate } from "./util";

export interface EngineConfig {
  model: string;
  secretKey: string;
  maxTokens: number;
  maxContextTokens: number;
  maxIterations: number;
  /** Cap for what enters the model context. */
  toolResultCap: number;
  /** Cap for what a tool-call card shows in the UI. */
  toolCardCap: number;
  now(): string;
}

export function defaultEngineConfig(model: string): EngineConfig {
  return {
    model,
    secretKey: "anthropic_api_key",
    maxTokens: 8192,
    maxContextTokens: 100_000,
    maxIterations: 25,
    toolResultCap: 60_000,
    toolCardCap: 4_000,
    now: () => new Date().toISOString(),
  };
}

export interface EngineDeps {
  storage: Storage;
  provider: LlmProvider;
  tools: Map<string, Tool>;
  secrets: SecretsProvider;
  config: EngineConfig;
  /** Persistence hook for model changes (main wires it to config.json). */
  onModelChange?: (model: string) => void;
  /** MCP host (Phase 3); its tools merge into the loop under a prefix. */
  mcp?: McpHost;
}

interface PermissionDecision {
  effect: "allow" | "deny";
  remember: boolean;
}

interface TurnState {
  abort: AbortController;
  permissionWaiters: Map<string, (decision: PermissionDecision) => void>;
}

interface PendingToolCall {
  callId: string;
  name: string;
  input: unknown;
}

/**
 * The agent engine. Owns sessions, the loop, permissions, and the event
 * stream. Transport-agnostic: the stdio protocol, tests, and (later) a
 * CLI all drive the same methods.
 */
export class Engine {
  private readonly listeners = new Set<(event: CoreEvent) => void>();
  private readonly active = new Map<string, TurnState>();

  constructor(private readonly deps: EngineDeps) {
    this.deps.mcp?.onStatus((status) => this.emit("mcp.status", { status }));
    this.deps.mcp?.onElicitation((request: McpElicitationRequest) =>
      this.emit("mcp.elicitation.requested", { request }),
    );
    this.deps.mcp?.onElicitationResolved((requestId) =>
      this.emit("mcp.elicitation.resolved", { requestId }),
    );
  }

  onEvent(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit<N extends CoreEventName>(event: N, params: CoreEventMap[N]): void {
    const payload: CoreEvent = {
      kind: "event",
      event,
      params: params as Record<string, unknown>,
    };
    for (const listener of this.listeners) listener(payload);
  }

  // ---- Command surface (see CoreRequestMap in @jd/contracts) ----

  createSession(params: { workdir?: string; title?: string }): Session {
    const workdir = params.workdir ?? process.cwd();
    const session = this.deps.storage.createSession({
      id: newId(),
      workdir,
      ...(params.title !== undefined ? { title: params.title } : {}),
      now: this.deps.config.now(),
    });
    this.emit("session.created", { session });
    return session;
  }

  listSessions(): { sessions: Session[] } {
    return { sessions: this.deps.storage.listSessions() };
  }

  openSession(params: { sessionId: string }): { messages: Message[]; usage: SessionUsage } {
    const session = this.requireSession(params.sessionId);
    const result = {
      messages: this.deps.storage.listMessages(session.id),
      usage: this.deps.storage.getSessionUsage(session.id),
    };
    this.emit("session.history", {
      sessionId: session.id,
      messages: result.messages,
    });
    return result;
  }

  deleteSession(params: { sessionId: string }): { ok: true } {
    this.abortTurn(params);
    this.deps.storage.deleteSession(params.sessionId);
    return { ok: true };
  }

  sendMessage(params: { sessionId: string; content: string }): { ok: true } {
    const session = this.requireSession(params.sessionId);
    if (this.active.has(session.id)) {
      throw new EngineError("turn_in_progress", "A turn is already running in this session. Abort it first.");
    }
    const turn: TurnState = {
      abort: new AbortController(),
      permissionWaiters: new Map(),
    };
    this.active.set(session.id, turn);
    // Fire-and-forget: the turn's lifecycle is fully reported via events.
    void this.runTurn(session, params.content, turn);
    return { ok: true };
  }

  abortTurn(params: { sessionId: string }): { ok: true } {
    const turn = this.active.get(params.sessionId);
    if (!turn) return { ok: true };
    turn.abort.abort();
    // Pending permission prompts resolve as "deny" so nothing hangs.
    for (const resolve of turn.permissionWaiters.values()) {
      resolve({ effect: "deny", remember: false });
    }
    turn.permissionWaiters.clear();
    return { ok: true };
  }

  respondPermission(params: {
    requestId: string;
    decision: "allow" | "deny";
    remember: boolean;
  }): { ok: true } {
    for (const turn of this.active.values()) {
      const resolve = turn.permissionWaiters.get(params.requestId);
      if (resolve) {
        resolve({ effect: params.decision, remember: params.remember });
        this.emit("permission.resolved", {
          requestId: params.requestId,
          decision: params.decision,
        });
        return { ok: true };
      }
    }
    throw new EngineError("unknown_request", `No pending permission request: ${params.requestId}`);
  }

  getConfig(): { provider: string; model: string; version: string; secretKey: string } {
    return {
      provider: this.deps.provider.name,
      model: this.deps.config.model,
      version: CORE_VERSION,
      secretKey: this.deps.config.secretKey,
    };
  }

  async listModels(): Promise<{ models: ModelInfo[] }> {
    if (!this.deps.provider.listModels) return { models: [] };
    try {
      return { models: await this.deps.provider.listModels() };
    } catch (err) {
      this.emit("log", { level: "warn", message: `model list failed: ${errorMessage(err)}` });
      return { models: [] };
    }
  }

  setModel(params: { model: string }): { ok: true; model: string } {
    const model = params.model.trim();
    if (model.length === 0) {
      throw new EngineError("invalid_model", "Model id must not be empty");
    }
    this.deps.config.model = model;
    this.deps.onModelChange?.(model);
    return { ok: true, model };
  }

  mcpList(): { servers: McpServerStatus[] } {
    return { servers: this.deps.mcp?.list() ?? [] };
  }

  async mcpAdd(params: { name: string; config: McpServerConfig }): Promise<{ ok: true }> {
    try {
      await this.requireMcp().addServer(params.name, params.config);
    } catch (err) {
      throw new EngineError("invalid_server", errorMessage(err));
    }
    return { ok: true };
  }

  async mcpRemove(params: { name: string }): Promise<{ ok: true }> {
    await this.requireMcp().removeServer(params.name);
    return { ok: true };
  }

  async mcpRestart(params: { name: string }): Promise<{ ok: true }> {
    await this.requireMcp().restartServer(params.name);
    return { ok: true };
  }

  mcpAuthorize(params: { name: string }): { ok: true } {
    try {
      this.requireMcp().authorizeServer(params.name);
    } catch (err) {
      throw new EngineError("invalid_server", errorMessage(err));
    }
    return { ok: true };
  }

  mcpRespondElicitation(params: McpElicitationResponse): { ok: true } {
    try {
      this.requireMcp().respondElicitation(params);
    } catch (err) {
      throw new EngineError("unknown_request", errorMessage(err));
    }
    return { ok: true };
  }

  private requireMcp(): McpHost {
    if (!this.deps.mcp) {
      throw new EngineError("mcp_unavailable", "MCP host is not configured");
    }
    return this.deps.mcp;
  }

  /** Native tools win name collisions; MCP tools fill the rest. */
  private mergedTools(): Map<string, Tool> {
    const merged = new Map(this.deps.tools);
    for (const [name, tool] of this.deps.mcp?.tools() ?? []) {
      if (!merged.has(name)) merged.set(name, tool);
    }
    return merged;
  }

  // ---- The turn loop ----

  private async runTurn(session: Session, userContent: string, turn: TurnState): Promise<void> {
    const { storage, config } = this.deps;
    const sessionId = session.id;
    const permissions = new PermissionEngine(storage.listRules());

    this.emit("turn.started", { sessionId });
    let iteration = 0;

    try {
      const userMessage: Message = {
        id: newId(),
        sessionId,
        role: "user",
        content: [{ type: "text", text: userContent }],
        createdAt: config.now(),
        usage: null,
      };
      storage.appendMessage(userMessage);
      this.emit("message.completed", { sessionId, message: userMessage });

      const current = storage.getSession(sessionId);
      if (current && current.title.length === 0) {
        const title = firstLine(userContent);
        storage.setSessionTitle(sessionId, title);
        this.emit("session.updated", { session: { ...current, title } });
      }

      while (!turn.abort.signal.aborted) {
        if (iteration >= config.maxIterations) {
          this.emit("log", {
            level: "warn",
            message: `Turn hit the iteration cap (${config.maxIterations}); stopping.`,
          });
          break;
        }
        iteration += 1;

        const step = await this.runModelStep(session, turn);
        if (!step || step.calls.length === 0 || turn.abort.signal.aborted) break;
        await this.runToolCalls(session, turn, permissions, step.calls);
      }
    } catch (err) {
      if (!turn.abort.signal.aborted) {
        this.emit("log", { level: "error", message: errorMessage(err) });
      }
    } finally {
      this.active.delete(sessionId);
      if (turn.abort.signal.aborted) {
        this.emit("turn.aborted", { sessionId });
      } else {
        this.emit("turn.completed", { sessionId });
      }
    }
  }

  private async runModelStep(
    session: Session,
    turn: TurnState,
  ): Promise<{ calls: PendingToolCall[] } | null> {
    const { storage, provider, secrets, config } = this.deps;
    const tools = this.mergedTools();
    const sessionId = session.id;

    const apiKey = await secrets.get(config.secretKey);
    if (!apiKey) {
      this.emit("secrets.missing", { key: config.secretKey });
      throw new EngineError("missing_secret", `Secret "${config.secretKey}" is not set.`);
    }

    const history = storage.listMessages(sessionId);
    const request: ProviderRequest = {
      system: buildSystemPrompt(session.workdir, [...tools.keys()], config.now()),
      model: config.model,
      messages: buildProviderMessages(history, config.maxContextTokens),
      tools: toToolSchemas(tools),
      maxTokens: config.maxTokens,
    };

    const assistantId = newId();
    let text = "";
    const calls: PendingToolCall[] = [];
    let usage: Usage | null = null;

    try {
      for await (const event of provider.stream(request, apiKey, turn.abort.signal)) {
        if (event.type === "text_delta") {
          text += event.text;
          this.emit("message.delta", { sessionId, messageId: assistantId, delta: event.text });
        } else if (event.type === "tool_call") {
          calls.push({ callId: event.callId, name: event.name, input: event.input });
        } else if (event.type === "message_done") {
          usage = event.usage;
        }
      }
    } catch (err) {
      if (turn.abort.signal.aborted) return null;
      throw err;
    }

    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: "text", text });
    for (const call of calls) {
      blocks.push({ type: "tool_call", callId: call.callId, name: call.name, input: call.input });
    }
    if (blocks.length > 0) {
      const message: Message = {
        id: assistantId,
        sessionId,
        role: "assistant",
        content: blocks,
        createdAt: config.now(),
        usage,
      };
      storage.appendMessage(message);
      this.emit("message.completed", { sessionId, message });
    }

    if (usage) {
      storage.appendUsage({ sessionId, provider: provider.name, model: config.model, usage }, config.now());
      this.emit("usage.updated", { sessionId, usage: storage.getSessionUsage(sessionId) });
    }

    return { calls };
  }

  private async runToolCalls(
    session: Session,
    turn: TurnState,
    permissions: PermissionEngine,
    calls: PendingToolCall[],
  ): Promise<void> {
    const { storage, config } = this.deps;
    const tools = this.mergedTools();
    const sessionId = session.id;
    const results: ToolResultBlock[] = [];

    for (const call of calls) {
      if (turn.abort.signal.aborted) break;

      const info: ToolCallInfo = {
        callId: call.callId,
        sessionId,
        name: call.name,
        input: call.input,
        state: "pending",
        result: null,
        isError: false,
        durationMs: null,
      };
      const emitCall = () => this.emit("toolcall.updated", { call: { ...info } });
      emitCall();

      const input =
        call.input != null && typeof call.input === "object"
          ? (call.input as Record<string, unknown>)
          : {};

      const tool = tools.get(call.name);
      if (!tool) {
        info.state = "failed";
        info.isError = true;
        info.result = `Unknown tool: ${call.name}`;
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: info.result,
          isError: true,
        });
        continue;
      }

      let effect = permissions.decide(call.name, input);
      if (effect === "ask") {
        const decision = await this.requestPermission(sessionId, turn, call);
        effect = decision.effect;
        if (decision.remember) {
          const rule = buildRememberRule(call.name, input, decision.effect, config.now());
          storage.addRule(rule, config.now());
          permissions = new PermissionEngine(storage.listRules());
        }
      }
      if (effect === "deny") {
        info.state = "denied";
        info.isError = true;
        info.result = "Permission denied by the user or a permission rule.";
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: "The user or a permission rule denied this tool call.",
          isError: true,
        });
        continue;
      }

      info.state = "running";
      emitCall();
      const startedAt = Date.now();
      try {
        const result = await tool.execute(input, {
          workdir: session.workdir,
          signal: turn.abort.signal,
        });
        info.state = result.isError ? "failed" : "done";
        info.isError = result.isError;
        info.result = truncate(result.content, config.toolCardCap);
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: truncate(result.content, config.toolResultCap),
          isError: result.isError,
        });
      } catch (err) {
        info.state = "failed";
        info.isError = true;
        info.result = errorMessage(err);
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: `Tool execution failed: ${errorMessage(err)}`,
          isError: true,
        });
      }
      info.durationMs = Date.now() - startedAt;
      emitCall();
    }

    if (results.length > 0) {
      // Results ride in a user-role message; the UI shows them on the
      // tool-call cards, so no event is emitted for this message.
      const message: Message = {
        id: newId(),
        sessionId,
        role: "user",
        content: results,
        createdAt: config.now(),
        usage: null,
      };
      storage.appendMessage(message);
    }
  }

  private async requestPermission(
    sessionId: string,
    turn: TurnState,
    call: PendingToolCall,
  ): Promise<PermissionDecision> {
    const requestId = newId();
    const request: PermissionRequest = {
      requestId,
      sessionId,
      call: { callId: call.callId, name: call.name, input: call.input },
    };
    return new Promise<PermissionDecision>((resolve) => {
      const wrapped = (decision: PermissionDecision) => {
        turn.permissionWaiters.delete(requestId);
        resolve(decision);
      };
      turn.permissionWaiters.set(requestId, wrapped);
      this.emit("permission.requested", { request });
    });
  }

  private requireSession(sessionId: string): Session {
    const session = this.deps.storage.getSession(sessionId);
    if (!session) throw new EngineError("unknown_session", `No session with id: ${sessionId}`);
    return session;
  }
}

/** Wire-level dispatch: method names map 1:1 onto engine methods. */
export async function dispatchCommand(
  engine: Engine,
  method: string,
  params: unknown,
): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "session.create":
      return engine.createSession(p as CoreRequestMap["session.create"]);
    case "session.list":
      return engine.listSessions();
    case "session.open":
      return engine.openSession(p as CoreRequestMap["session.open"]);
    case "session.delete":
      return engine.deleteSession(p as CoreRequestMap["session.delete"]);
    case "message.send":
      return engine.sendMessage(p as CoreRequestMap["message.send"]);
    case "turn.abort":
      return engine.abortTurn(p as CoreRequestMap["turn.abort"]);
    case "permission.respond":
      return engine.respondPermission(p as CoreRequestMap["permission.respond"]);
    case "config.get":
      return engine.getConfig();
    case "config.setModel":
      return engine.setModel(p as CoreRequestMap["config.setModel"]);
    case "models.list":
      return engine.listModels();
    case "mcp.servers.list":
      return engine.mcpList();
    case "mcp.server.add":
      return engine.mcpAdd(p as CoreRequestMap["mcp.server.add"]);
    case "mcp.server.remove":
      return engine.mcpRemove(p as CoreRequestMap["mcp.server.remove"]);
    case "mcp.server.restart":
      return engine.mcpRestart(p as CoreRequestMap["mcp.server.restart"]);
    case "mcp.server.authorize":
      return engine.mcpAuthorize(p as CoreRequestMap["mcp.server.authorize"]);
    case "mcp.elicitation.respond":
      return engine.mcpRespondElicitation(
        p as unknown as CoreRequestMap["mcp.elicitation.respond"],
      );
    default:
      throw new EngineError("unknown_method", `Unknown core method: ${method}`);
  }
}
