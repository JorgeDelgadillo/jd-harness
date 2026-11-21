import {
  CORE_VERSION,
  type ContentBlock,
  type CoreEvent,
  type CoreEventMap,
  type CoreEventName,
  type CoreRequestMap,
  type AgentBackend,
  type FileContent,
  type FileEntry,
  type GitDiff,
  type GitStatus,
  type Message,
  type ModelInfo,
  type McpElicitationRequest,
  type McpElicitationResponse,
  type McpServerConfig,
  type McpServerStatus,
  type PermissionMode,
  type PermissionRequest,
  type OpenCodeStatus,
  type OpenCodeLoginAttempt,
  type OpenCodeLoginState,
  type Session,
  type SessionExportFormat,
  type SessionSearchHit,
  type SessionUsage,
  type ToolCallInfo,
  type ToolResultBlock,
  type Usage,
  type UsageBreakdown,
} from "@jd/contracts";
import type { LlmProvider, ProviderMessage, ProviderRequest } from "@jd/providers";
import type { OpenCodeEvent, OpenCodeHost } from "@jd/opencode";
import type { McpHost } from "@jd/mcp";
import type { Storage } from "@jd/storage";
import {
  buildProviderMessages,
  buildSystemPrompt,
  historyTokenCount,
  splitForCompaction,
  toToolSchemas,
} from "./context";
import { buildRememberRule, PermissionEngine } from "./permissions";
import { resolveWithin, sessionRoot } from "./paths";
import { parseGitStatus, runGit } from "./git";
import { EngineError, type SecretsProvider, type Tool } from "./types";
import { errorMessage, firstLine, newId, openExternalUrl, truncate } from "./util";
import { closeSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface EngineConfig {
  model: string;
  secretKey: string;
  permissionMode: PermissionMode;
  agentBackend: AgentBackend;
  opencodeModel: string;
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
    permissionMode: "ask",
    agentBackend: "native",
    opencodeModel: "",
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
  /** Fallback workdir for new sessions when the caller omits one. */
  defaultWorkdir?: string;
  /** Persistence hook for model changes (main wires it to config.json). */
  onModelChange?: (model: string) => void;
  /** Persistence hook for the global permission posture. */
  onPermissionModeChange?: (mode: PermissionMode) => void;
  /** Persistence hook for the default agent backend. */
  onBackendChange?: (backend: AgentBackend) => void;
  /** Persistence hook for the default OpenCode model. */
  onOpenCodeModelChange?: (model: string) => void;
  /** OpenCode host (Phase 5); sessions with backend=opencode route here. */
  opencode?: OpenCodeHost;
  /** Swap providers (main persists the choice and returns the new wiring). */
  setProvider?: (provider: string) => {
    provider: LlmProvider;
    model: string;
    secretKey: string;
  };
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

interface OpenCodeCallState {
  name: string;
  input: unknown;
  state: ToolCallInfo["state"];
  result: string;
  isError: boolean;
  detail: string | null;
  rawInput: string;
  startedAt: number;
  durationMs: number | null;
}

interface OpenCodeTurnState {
  sessionId: string;
  openCodeSessionId: string;
  assistantId: string;
  turn: TurnState;
  text: string;
  reasoning: string;
  calls: Map<string, OpenCodeCallState>;
  results: ToolResultBlock[];
  usage: Usage | null;
  idleTimer: NodeJS.Timeout | null;
  finished: boolean;
  finish: (outcome: "succeeded" | "failed" | "interrupted", error?: string) => void;
}

interface PendingOpenCodePermission {
  sessionId: string;
  openCodeSessionId: string;
  openCodeRequestId: string;
}

/**
 * The agent engine. Owns sessions, the loop, permissions, and the event
 * stream. Transport-agnostic: the stdio protocol, tests, and (later) a
 * CLI all drive the same methods.
 */
export class Engine {
  private readonly listeners = new Set<(event: CoreEvent) => void>();
  private readonly active = new Map<string, TurnState>();
  private readonly openCodeTurns = new Map<string, OpenCodeTurnState>();
  private readonly openCodeSessionMap = new Map<string, string>();
  private readonly openCodePermissions = new Map<string, PendingOpenCodePermission>();

  constructor(private readonly deps: EngineDeps) {
    this.deps.mcp?.onStatus((status) => this.emit("mcp.status", { status }));
    this.deps.mcp?.onElicitation((request: McpElicitationRequest) =>
      this.emit("mcp.elicitation.requested", { request }),
    );
    this.deps.mcp?.onElicitationResolved((requestId) =>
      this.emit("mcp.elicitation.resolved", { requestId }),
    );
    this.deps.opencode?.onStatus((status) => this.emit("opencode.status", { status }));
    this.deps.opencode?.onEvent((event) => this.handleOpenCodeEvent(event));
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
    const workdir = params.workdir ?? this.deps.defaultWorkdir ?? process.cwd();
    const session = this.deps.storage.createSession({
      id: newId(),
      workdir,
      backend: this.deps.config.agentBackend,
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
      throw new EngineError(
        "turn_in_progress",
        "A turn is already running in this session. Abort it first.",
      );
    }
    const turn: TurnState = {
      abort: new AbortController(),
      permissionWaiters: new Map(),
    };
    this.active.set(session.id, turn);
    // Fire-and-forget: the turn's lifecycle is fully reported via events.
    if (session.backend === "opencode") {
      void this.runOpenCodeTurn(session, params.content, turn);
    } else {
      void this.runTurn(session, params.content, turn);
    }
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

    const openCodeTurn = this.openCodeTurnForSession(params.sessionId);
    if (openCodeTurn && this.deps.opencode) {
      void this.deps.opencode.interrupt(openCodeTurn.openCodeSessionId).catch(() => undefined);
    }
    for (const [requestId, pending] of this.openCodePermissions) {
      if (pending.sessionId !== params.sessionId) continue;
      this.openCodePermissions.delete(requestId);
      this.emit("permission.resolved", { requestId, decision: "deny" });
      if (this.deps.opencode) {
        void this.deps.opencode
          .replyPermission(pending.openCodeSessionId, pending.openCodeRequestId, "reject")
          .catch(() => undefined);
      }
    }
    return { ok: true };
  }

  respondPermission(params: { requestId: string; decision: "allow" | "deny"; remember: boolean }): {
    ok: true;
  } {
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

    const pending = this.openCodePermissions.get(params.requestId);
    if (pending) {
      this.openCodePermissions.delete(params.requestId);
      const decision = params.decision === "deny" ? "reject" : params.remember ? "always" : "once";
      if (this.deps.opencode) {
        void this.deps.opencode
          .replyPermission(pending.openCodeSessionId, pending.openCodeRequestId, decision)
          .catch((err: unknown) => {
            this.emit("log", {
              level: "warn",
              message: `OpenCode permission reply failed: ${errorMessage(err)}`,
            });
          });
      }
      this.emit("permission.resolved", {
        requestId: params.requestId,
        decision: params.decision,
      });
      return { ok: true };
    }

    throw new EngineError("unknown_request", `No pending permission request: ${params.requestId}`);
  }

  getConfig(): {
    provider: string;
    model: string;
    version: string;
    secretKey: string;
    requiresApiKey: boolean;
    permissionMode: PermissionMode;
    agentBackend: AgentBackend;
    opencodeModel: string;
  } {
    return {
      provider: this.deps.provider.name,
      model: this.deps.config.model,
      version: CORE_VERSION,
      secretKey: this.deps.config.secretKey,
      requiresApiKey: this.deps.provider.requiresApiKey !== false,
      permissionMode: this.deps.config.permissionMode,
      agentBackend: this.deps.config.agentBackend,
      opencodeModel: this.deps.config.opencodeModel,
    };
  }

  async listModels(): Promise<{ models: ModelInfo[] }> {
    if (!this.deps.provider.listModels) return { models: [] };
    try {
      const requiresKey = this.deps.provider.requiresApiKey !== false;
      const apiKey = requiresKey
        ? ((await this.deps.secrets.get(this.deps.config.secretKey)) ?? "")
        : "";
      return { models: await this.deps.provider.listModels(apiKey) };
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

  setProvider(params: { provider: string }): {
    ok: true;
    provider: string;
    model: string;
    secretKey: string;
    requiresApiKey: boolean;
  } {
    const next = this.deps.setProvider?.(params.provider);
    if (!next) {
      throw new EngineError("provider_unavailable", "Provider switching is not configured");
    }
    this.deps.provider = next.provider;
    this.deps.config.model = next.model;
    this.deps.config.secretKey = next.secretKey;
    return {
      ok: true,
      provider: next.provider.name,
      model: next.model,
      secretKey: next.secretKey,
      requiresApiKey: next.provider.requiresApiKey !== false,
    };
  }

  setPermissionMode(params: { mode: PermissionMode }): { ok: true; mode: PermissionMode } {
    if (params.mode !== "ask" && params.mode !== "auto") {
      throw new EngineError("invalid_mode", 'Permission mode must be "ask" or "auto"');
    }
    this.deps.config.permissionMode = params.mode;
    this.deps.onPermissionModeChange?.(params.mode);
    return { ok: true, mode: params.mode };
  }

  setBackend(params: { backend: AgentBackend }): { ok: true; backend: AgentBackend } {
    if (params.backend !== "native" && params.backend !== "opencode") {
      throw new EngineError("invalid_backend", 'Agent backend must be "native" or "opencode"');
    }
    this.deps.config.agentBackend = params.backend;
    this.deps.onBackendChange?.(params.backend);
    return { ok: true, backend: params.backend };
  }

  setOpenCodeModel(params: { model: string }): { ok: true; model: string } {
    const model = params.model.trim();
    if (model.length === 0) {
      throw new EngineError("invalid_model", "OpenCode model id must not be empty");
    }
    this.deps.config.opencodeModel = model;
    this.deps.onOpenCodeModelChange?.(model);
    return { ok: true, model };
  }

  async setSessionOpenCodeModel(params: {
    sessionId: string;
    model: string;
  }): Promise<{ ok: true; model: string }> {
    const session = this.requireSession(params.sessionId);
    if (session.backend !== "opencode") {
      throw new EngineError("invalid_backend", "This session does not use OpenCode");
    }
    const model = params.model.trim();
    if (model.length === 0) {
      throw new EngineError("invalid_model", "OpenCode model id must not be empty");
    }
    const openCodeSessionId = this.deps.storage.getOpenCodeSessionId(params.sessionId);
    if (openCodeSessionId) {
      await this.requireOpenCode().switchModel(openCodeSessionId, model);
    }
    this.deps.config.opencodeModel = model;
    this.deps.onOpenCodeModelChange?.(model);
    return { ok: true, model };
  }

  setSessionBackend(params: { sessionId: string; backend: AgentBackend }): { session: Session } {
    const session = this.requireSession(params.sessionId);
    if (params.backend !== "native" && params.backend !== "opencode") {
      throw new EngineError("invalid_backend", 'Agent backend must be "native" or "opencode"');
    }
    if (this.deps.storage.listMessages(session.id).length > 0) {
      throw new EngineError(
        "session_not_empty",
        "The agent backend can only change before the first message; create a new session instead.",
      );
    }
    if (session.backend !== params.backend) {
      this.deps.storage.setSessionBackend(session.id, params.backend);
    }
    const updated = this.requireSession(session.id);
    this.emit("session.updated", { session: updated });
    return { session: updated };
  }

  async openCodeStatus(): Promise<{ status: OpenCodeStatus }> {
    const host = this.deps.opencode;
    if (!host) {
      return {
        status: {
          available: false,
          version: null,
          binary: null,
          authenticated: false,
          running: false,
          serverUrl: null,
          error: "OpenCode host is not configured",
          providers: [],
          accounts: [],
          modelCount: 0,
        },
      };
    }
    if (host.status().version === null) await host.detect();
    return { status: host.status() };
  }

  async refreshOpenCode(directory?: string): Promise<{ status: OpenCodeStatus }> {
    const host = this.requireOpenCode();
    return { status: await host.refresh(directory) };
  }

  async restartOpenCode(directory?: string): Promise<{ status: OpenCodeStatus }> {
    const host = this.requireOpenCode();
    return { status: await host.restart(directory) };
  }

  async activateOpenCodeAccount(credentialId: string): Promise<{ ok: true }> {
    await this.requireOpenCode().activateCredential(credentialId);
    return { ok: true };
  }

  async removeOpenCodeAccount(credentialId: string): Promise<{ ok: true }> {
    await this.requireOpenCode().removeCredential(credentialId);
    return { ok: true };
  }

  async listOpenCodeModels(directory?: string): Promise<{ models: ModelInfo[] }> {
    const host = this.requireOpenCode();
    return { models: await host.models(directory) };
  }

  async startOpenCodeLogin(directory?: string): Promise<{ attempt: OpenCodeLoginAttempt }> {
    const host = this.requireOpenCode();
    const attempt = await host.startLogin(directory);
    openExternalUrl(attempt.url);
    return { attempt };
  }

  async openCodeLoginStatus(params: {
    attemptId: string;
    directory?: string;
  }): Promise<{ state: OpenCodeLoginState }> {
    const host = this.requireOpenCode();
    const result = await host.loginStatus(params.attemptId, params.directory);
    return { state: { status: result.status, message: result.message } };
  }

  async completeOpenCodeLogin(params: {
    attemptId: string;
    code?: string;
    directory?: string;
  }): Promise<{ ok: true }> {
    const host = this.requireOpenCode();
    await host.completeLogin(params.attemptId, params.code, params.directory);
    return { ok: true };
  }

  async cancelOpenCodeLogin(params: {
    attemptId: string;
    directory?: string;
  }): Promise<{ ok: true }> {
    const host = this.requireOpenCode();
    await host.cancelLogin(params.attemptId, params.directory);
    return { ok: true };
  }

  private requireOpenCode(): OpenCodeHost {
    if (!this.deps.opencode) {
      throw new EngineError("opencode_unavailable", "OpenCode host is not configured");
    }
    return this.deps.opencode;
  }

  getUsage(params: { sessionId?: string }): { sessions: UsageBreakdown[] } {
    if (params.sessionId) this.requireSession(params.sessionId);
    return { sessions: this.deps.storage.getUsageBreakdown(params.sessionId) };
  }

  searchSessions(params: { query: string }): { hits: SessionSearchHit[] } {
    const query = params.query.trim();
    if (query.length === 0) return { hits: [] };
    const hits = this.deps.storage.searchMessages(query).map((row) => ({
      sessionId: row.sessionId,
      sessionTitle: row.sessionTitle,
      messageId: row.messageId,
      role: row.role,
      snippet: snippetAround(blocksText(row.content), query),
      createdAt: row.createdAt,
    }));
    return { hits };
  }

  branchSession(params: { sessionId: string; messageId?: string }): { session: Session } {
    const source = this.requireSession(params.sessionId);
    if (source.backend === "opencode") {
      throw new EngineError(
        "branch_unsupported",
        "Branching an OpenCode session is not supported yet; use OpenCode's session fork instead.",
      );
    }
    const messages = this.deps.storage.listMessages(source.id);
    let index = messages.length - 1;
    if (params.messageId !== undefined) {
      index = messages.findIndex((message) => message.id === params.messageId);
      if (index === -1) {
        throw new EngineError("unknown_message", `No message with id: ${params.messageId}`);
      }
    }
    if (index < 0) {
      throw new EngineError("empty_session", "There is nothing to branch yet");
    }
    // Keep tool results that belong to the branch point's assistant turn,
    // so the copied transcript never ends with an unanswered tool call.
    while (
      index + 1 < messages.length &&
      messages[index + 1]?.role === "user" &&
      messages[index + 1]?.content.every((block) => block.type === "tool_result")
    ) {
      index += 1;
    }

    const now = this.deps.config.now();
    const session = this.deps.storage.createSession({
      id: newId(),
      workdir: source.workdir,
      title: `${source.title || "Session"} (branch)`,
      now,
    });
    for (const message of messages.slice(0, index + 1)) {
      this.deps.storage.appendMessage({ ...message, id: newId(), sessionId: session.id });
    }
    this.emit("session.created", { session });
    this.emit("session.updated", { session });
    return { session };
  }

  exportSession(params: { sessionId: string; format: SessionExportFormat }): { path: string } {
    const session = this.requireSession(params.sessionId);
    const messages = this.deps.storage.listMessages(session.id);
    const content =
      params.format === "json"
        ? `${JSON.stringify({ session, exportedAt: this.deps.config.now(), messages }, null, 2)}\n`
        : renderMarkdown(session, messages);
    const extension = params.format === "json" ? "json" : "md";
    const target = path.join(session.workdir, `jd-harness-${session.id}.${extension}`);
    try {
      writeFileSync(target, content);
    } catch (err) {
      throw new EngineError("export_failed", errorMessage(err));
    }
    return { path: target };
  }

  listFiles(params: { sessionId: string; path?: string }): { entries: FileEntry[] } {
    const session = this.requireSession(params.sessionId);
    const root = sessionRoot(session.workdir);
    const target = resolveWithin(root, params.path ?? "");
    let stats;
    try {
      stats = statSync(target);
    } catch (err) {
      throw new EngineError("unknown_path", errorMessage(err));
    }
    if (!stats.isDirectory()) {
      throw new EngineError("not_a_directory", `${params.path ?? "."} is not a directory`);
    }

    const entries = readdirSync(target, { withFileTypes: true })
      .filter((entry) => !HIDDEN_ENTRIES.has(entry.name))
      .map((entry): FileEntry => {
        const full = path.join(target, entry.name);
        const relative = path.relative(root, full).split(path.sep).join("/");
        let isDirectory = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            isDirectory = statSync(full).isDirectory();
          } catch {
            isDirectory = false;
          }
        }
        let size: number | null = null;
        if (!isDirectory) {
          try {
            size = statSync(full).size;
          } catch {
            size = null;
          }
        }
        return {
          name: entry.name,
          path: relative,
          type: isDirectory ? "directory" : "file",
          size,
        };
      })
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    return { entries };
  }

  readFile(params: { sessionId: string; path: string }): FileContent {
    const session = this.requireSession(params.sessionId);
    const root = sessionRoot(session.workdir);
    const target = resolveWithin(root, params.path);
    let stats;
    try {
      stats = statSync(target);
    } catch (err) {
      throw new EngineError("unknown_path", errorMessage(err));
    }
    if (!stats.isFile()) {
      throw new EngineError("not_a_file", `${params.path} is not a file`);
    }

    const length = Math.min(stats.size, MAX_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(target, "r");
    try {
      readSync(fd, buffer, 0, length, 0);
    } finally {
      closeSync(fd);
    }
    const binary = buffer.includes(0);
    return {
      path: path.relative(root, target).split(path.sep).join("/"),
      content: binary ? "" : buffer.toString("utf8"),
      truncated: stats.size > MAX_FILE_BYTES,
      binary,
    };
  }

  async gitStatus(params: { sessionId: string }): Promise<{ status: GitStatus }> {
    const session = this.requireSession(params.sessionId);
    try {
      const check = await runGit(session.workdir, ["rev-parse", "--is-inside-work-tree"]);
      if (check.code !== 0 || check.stdout.trim() !== "true") {
        return {
          status: { available: true, isRepo: false, branch: null, files: [], error: null },
        };
      }
      const result = await runGit(session.workdir, [
        "status",
        "--porcelain=v1",
        "-b",
        "--untracked-files=all",
      ]);
      if (result.code !== 0) {
        return {
          status: {
            available: true,
            isRepo: true,
            branch: null,
            files: [],
            error: result.stderr.trim() || "git status failed",
          },
        };
      }
      return { status: parseGitStatus(result.stdout) };
    } catch (err) {
      return {
        status: {
          available: false,
          isRepo: false,
          branch: null,
          files: [],
          error: errorMessage(err),
        },
      };
    }
  }

  async gitDiff(params: { sessionId: string; path: string; staged: boolean }): Promise<GitDiff> {
    const session = this.requireSession(params.sessionId);
    // Keep git pathspecs confined to the session workdir.
    resolveWithin(sessionRoot(session.workdir), params.path);
    const { status } = await this.gitStatus({ sessionId: params.sessionId });
    if (!status.available) {
      throw new EngineError("git_unavailable", status.error ?? "git is not available");
    }
    if (!status.isRepo) {
      throw new EngineError("not_a_git_repo", "The session workdir is not a git repository");
    }

    const file = status.files.find((entry) => entry.path === params.path);
    const args = file?.untracked
      ? ["diff", "--no-index", "--no-color", "--", "/dev/null", params.path]
      : params.staged
        ? ["diff", "--cached", "--no-color", "--", params.path]
        : ["diff", "--no-color", "--", params.path];

    const result = await runGit(session.workdir, args);
    // git diff --no-index exits 1 when the files differ; anything above is a
    // real failure.
    if (result.code > 1) {
      throw new EngineError("git_diff_failed", result.stderr.trim() || "git diff failed");
    }
    const truncated = result.stdout.length > MAX_DIFF_BYTES;
    return {
      path: params.path,
      diff: truncated ? result.stdout.slice(0, MAX_DIFF_BYTES) : result.stdout,
      staged: params.staged,
      truncated,
    };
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

  private async runOpenCodeTurn(
    session: Session,
    userContent: string,
    turn: TurnState,
  ): Promise<void> {
    const { storage, config } = this.deps;
    const sessionId = session.id;
    const host = this.deps.opencode;
    this.emit("turn.started", { sessionId });
    let state: OpenCodeTurnState | null = null;

    try {
      if (!host) {
        throw new EngineError("opencode_unavailable", "OpenCode host is not configured");
      }
      let openCodeStatus = host.status();
      if (!openCodeStatus.authenticated) {
        openCodeStatus = await host.refresh(session.workdir);
      }
      if (!openCodeStatus.authenticated) {
        throw new EngineError(
          "opencode_login_required",
          "OpenCode is not signed in. Open Settings → Connections → OpenCode → Sign in, or run `opencode auth login` in a terminal and refresh.",
        );
      }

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

      let openCodeSessionId = storage.getOpenCodeSessionId(sessionId);
      if (openCodeSessionId) {
        const exists = await host.sessionExists(openCodeSessionId).catch(() => false);
        if (!exists) openCodeSessionId = null;
      }
      if (!openCodeSessionId) {
        openCodeSessionId = await host.createSession({
          directory: session.workdir,
          ...(session.title.length > 0
            ? { title: session.title }
            : { title: firstLine(userContent) }),
          ...(config.opencodeModel.length > 0 ? { model: config.opencodeModel } : {}),
        });
        storage.setOpenCodeSessionId(sessionId, openCodeSessionId);
      }
      this.openCodeSessionMap.set(openCodeSessionId, sessionId);
      console.error(
        `[opencode] turn session=${sessionId} oc=${openCodeSessionId} model=${config.opencodeModel || "(default)"}`,
      );

      const assistantId = newId();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      let finishFn: (
        outcome: "succeeded" | "failed" | "interrupted",
        error?: string,
      ) => void = () => undefined;

      state = {
        sessionId,
        openCodeSessionId,
        assistantId,
        turn,
        text: "",
        reasoning: "",
        calls: new Map(),
        results: [],
        usage: null,
        idleTimer: null,
        finished: false,
        finish: (outcome, error) => finishFn(outcome, error),
      };

      finishFn = (outcome, error) => {
        const currentState = state;
        if (!currentState || currentState.finished) return;
        currentState.finished = true;
        if (currentState.idleTimer) clearTimeout(currentState.idleTimer);
        this.openCodeTurns.delete(openCodeSessionId);

        for (const [requestId, pending] of this.openCodePermissions) {
          if (pending.sessionId !== sessionId) continue;
          this.openCodePermissions.delete(requestId);
          this.emit("permission.resolved", { requestId, decision: "deny" });
        }

        // The session may have been deleted while the turn was running.
        // Never write a late assistant message into a deleted session.
        if (!this.deps.storage.getSession(sessionId)) {
          this.active.delete(sessionId);
          resolveDone();
          return;
        }

        if (error) {
          this.emit("log", { level: "error", message: error });
          if (currentState.text.length > 0) {
            currentState.text += `\n\n**OpenCode error:** ${error}`;
          }
        }

        const blocks: ContentBlock[] = [];
        if (currentState.text.length > 0) {
          blocks.push({ type: "text", text: currentState.text });
        } else if (error) {
          blocks.push({ type: "text", text: `**OpenCode error:** ${error}` });
        }
        for (const [callId, call] of currentState.calls) {
          blocks.push({
            type: "tool_call",
            callId,
            name: call.name,
            input: call.input,
          });
        }
        if (blocks.length > 0) {
          const message: Message = {
            id: assistantId,
            sessionId,
            role: "assistant",
            content: blocks,
            createdAt: config.now(),
            usage: currentState.usage,
          };
          storage.appendMessage(message);
          this.emit("message.completed", { sessionId, message });
        }
        if (currentState.results.length > 0) {
          storage.appendMessage({
            id: newId(),
            sessionId,
            role: "user",
            content: currentState.results,
            createdAt: config.now(),
            usage: null,
          });
        }

        this.active.delete(sessionId);
        if (turn.abort.signal.aborted || outcome === "interrupted") {
          this.emit("turn.aborted", { sessionId });
        } else {
          this.emit("turn.completed", { sessionId });
        }
        resolveDone();
      };

      this.openCodeTurns.set(openCodeSessionId, state);
      turn.abort.signal.addEventListener(
        "abort",
        () => {
          void host.interrupt(openCodeSessionId).catch(() => undefined);
          setTimeout(() => {
            if (state && !state.finished) state.finish("interrupted");
          }, 5_000);
        },
        { once: true },
      );

      await host.prompt(openCodeSessionId, userContent);
      console.error(`[opencode] prompt queued oc=${openCodeSessionId}`);
      await done;
    } catch (err) {
      if (state && !state.finished) {
        state.finish("failed", errorMessage(err));
      } else {
        this.active.delete(sessionId);
        if (!turn.abort.signal.aborted) {
          const text = errorMessage(err);
          this.emit("log", { level: "error", message: text });
          const errorNotice: Message = {
            id: newId(),
            sessionId,
            role: "assistant",
            content: [{ type: "text", text: `**OpenCode error:** ${text}` }],
            createdAt: config.now(),
            usage: null,
          };
          storage.appendMessage(errorNotice);
          this.emit("message.completed", { sessionId, message: errorNotice });
        }
        this.emit(turn.abort.signal.aborted ? "turn.aborted" : "turn.completed", {
          sessionId,
        });
      }
    }
  }

  private handleOpenCodeEvent(event: OpenCodeEvent): void {
    const state = this.openCodeTurns.get(event.sessionId);
    if (!state) return;

    switch (event.type) {
      case "text": {
        state.text += event.delta;
        this.emit("message.delta", {
          sessionId: state.sessionId,
          messageId: state.assistantId,
          delta: event.delta,
        });
        break;
      }
      case "reasoning-start": {
        if (state.reasoning.length > 0 && !state.reasoning.endsWith("\n\n")) {
          state.reasoning += "\n\n";
          this.emit("message.reasoning.delta", {
            sessionId: state.sessionId,
            messageId: state.assistantId,
            delta: "\n\n",
          });
        }
        break;
      }
      case "reasoning": {
        state.reasoning += event.delta;
        this.emit("message.reasoning.delta", {
          sessionId: state.sessionId,
          messageId: state.assistantId,
          delta: event.delta,
        });
        break;
      }
      case "tool-start": {
        const call = this.ensureOpenCodeCall(state, event.callId, event.name);
        call.name = event.name;
        call.state = "running";
        call.startedAt = Date.now();
        state.calls.set(event.callId, call);
        this.emitOpenCodeTool(state, event.callId);
        break;
      }
      case "tool-input": {
        const call = this.ensureOpenCodeCall(state, event.callId);
        call.rawInput += event.delta;
        call.detail = partialToolInputDetail(call.rawInput);
        state.calls.set(event.callId, call);
        this.emitOpenCodeTool(state, event.callId);
        break;
      }
      case "tool-input-end": {
        const call = this.ensureOpenCodeCall(state, event.callId);
        call.rawInput = event.text;
        const parsed = parseToolInput(event.text);
        if (parsed !== null) call.input = parsed;
        call.detail = toolInputDetail(parsed ?? event.text);
        state.calls.set(event.callId, call);
        this.emitOpenCodeTool(state, event.callId);
        break;
      }
      case "tool-call": {
        const call = this.ensureOpenCodeCall(state, event.callId);
        call.input = event.input;
        call.state = "running";
        call.detail = toolInputDetail(event.input);
        state.calls.set(event.callId, call);
        this.emitOpenCodeTool(state, event.callId);
        break;
      }
      case "tool-result": {
        const call = this.ensureOpenCodeCall(state, event.callId);
        call.state = event.isError ? "failed" : "done";
        call.result = event.content;
        call.isError = event.isError;
        call.durationMs = Date.now() - call.startedAt;
        state.calls.set(event.callId, call);
        state.results.push({
          type: "tool_result",
          callId: event.callId,
          content: event.content,
          isError: event.isError,
        });
        this.emitOpenCodeTool(state, event.callId);
        break;
      }
      case "status": {
        this.emit("turn.status", {
          sessionId: state.sessionId,
          status: {
            status: event.status,
            message: event.message,
            attempt: event.attempt,
          },
        });
        break;
      }
      case "permission": {
        if (this.deps.config.permissionMode === "auto") {
          void this.deps.opencode
            ?.replyPermission(state.openCodeSessionId, event.requestId, "once")
            .catch(() => undefined);
          break;
        }
        const requestId = newId();
        this.openCodePermissions.set(requestId, {
          sessionId: state.sessionId,
          openCodeSessionId: state.openCodeSessionId,
          openCodeRequestId: event.requestId,
        });
        this.emit("permission.requested", {
          request: {
            requestId,
            sessionId: state.sessionId,
            call: {
              callId: event.requestId,
              name: event.action,
              input: { resources: event.resources, message: event.message },
            },
          },
        });
        break;
      }
      case "usage":
        this.recordOpenCodeUsage(event.sessionId, event);
        break;
      case "done":
        console.error(
          `[opencode] done session=${event.sessionId} outcome=${event.outcome}${event.error ? ` error=${event.error}` : ""}`,
        );
        if (state.idleTimer) {
          clearTimeout(state.idleTimer);
          state.idleTimer = null;
        }
        state.finish(event.outcome, event.error ?? undefined);
        break;
      case "idle":
        if (!state.idleTimer) {
          state.idleTimer = setTimeout(() => {
            state.finish("succeeded");
          }, 1_500);
        }
        break;
    }
  }

  private ensureOpenCodeCall(
    state: OpenCodeTurnState,
    callId: string,
    name = "tool",
  ): OpenCodeCallState {
    const existing = state.calls.get(callId);
    if (existing) return existing;
    const call: OpenCodeCallState = {
      name,
      input: {},
      state: "running",
      result: "",
      isError: false,
      detail: null,
      rawInput: "",
      startedAt: Date.now(),
      durationMs: null,
    };
    state.calls.set(callId, call);
    return call;
  }

  private emitOpenCodeTool(state: OpenCodeTurnState, callId: string): void {
    const call = state.calls.get(callId);
    if (!call) return;
    const info: ToolCallInfo = {
      callId,
      sessionId: state.sessionId,
      name: call.name,
      input: call.input,
      state: call.state,
      result: call.result.length > 0 ? call.result : null,
      isError: call.isError,
      durationMs: call.durationMs,
      detail: call.detail,
    };
    this.emit("toolcall.updated", { call: info });
  }

  private openCodeTurnForSession(sessionId: string): OpenCodeTurnState | undefined {
    for (const state of this.openCodeTurns.values()) {
      if (state.sessionId === sessionId) return state;
    }
    return undefined;
  }

  private recordOpenCodeUsage(
    openCodeSessionId: string,
    event: { cost: number; inputTokens: number; outputTokens: number },
  ): void {
    const sessionId = this.openCodeSessionMap.get(openCodeSessionId);
    if (!sessionId) return;
    const previousState = this.deps.storage.getOpenCodeUsageState(sessionId);
    const previous = {
      input: previousState?.inputTokens ?? 0,
      output: previousState?.outputTokens ?? 0,
      cost: previousState?.costUsd ?? 0,
    };
    const current = {
      input: event.inputTokens,
      output: event.outputTokens,
      cost: event.cost,
    };
    const reset =
      current.input < previous.input ||
      current.output < previous.output ||
      current.cost < previous.cost;
    const delta = reset
      ? current
      : {
          input: current.input - previous.input,
          output: current.output - previous.output,
          cost: current.cost - previous.cost,
        };
    this.deps.storage.setOpenCodeUsageState(sessionId, {
      inputTokens: current.input,
      outputTokens: current.output,
      costUsd: current.cost,
    });

    const state = this.openCodeTurns.get(openCodeSessionId);
    if (state) {
      state.usage = {
        inputTokens: (state.usage?.inputTokens ?? 0) + delta.input,
        outputTokens: (state.usage?.outputTokens ?? 0) + delta.output,
      };
    }
    if (delta.input === 0 && delta.output === 0 && delta.cost === 0) return;

    this.deps.storage.appendUsage(
      {
        sessionId,
        provider: "opencode",
        model: this.deps.config.opencodeModel || "opencode",
        usage: { inputTokens: delta.input, outputTokens: delta.output },
        inputCostUsd: delta.cost,
        outputCostUsd: 0,
      },
      this.deps.config.now(),
    );
    this.emit("usage.updated", {
      sessionId,
      usage: this.deps.storage.getSessionUsage(sessionId),
    });
  }

  private async runModelStep(
    session: Session,
    turn: TurnState,
  ): Promise<{ calls: PendingToolCall[] } | null> {
    const { storage, provider, secrets, config } = this.deps;
    const tools = this.mergedTools();
    const sessionId = session.id;

    const requiresKey = provider.requiresApiKey !== false;
    let apiKey = "";
    if (requiresKey) {
      apiKey = (await secrets.get(config.secretKey)) ?? "";
      if (!apiKey) {
        this.emit("secrets.missing", { key: config.secretKey });
        throw new EngineError("missing_secret", `Secret "${config.secretKey}" is not set.`);
      }
    }

    const history = storage.listMessages(sessionId);
    const messages = await this.buildContext(session, history, apiKey);
    const request: ProviderRequest = {
      system: buildSystemPrompt(session.workdir, [...tools.keys()], config.now()),
      model: config.model,
      messages,
      tools: toToolSchemas(tools),
      maxTokens: config.maxTokens,
    };

    const assistantId = newId();
    let text = "";
    const calls: PendingToolCall[] = [];
    let usage: Usage | null = null;
    let aborted = false;

    let emitted = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        for await (const event of provider.stream(request, apiKey, turn.abort.signal)) {
          emitted = true;
          if (event.type === "text_delta") {
            text += event.text;
            this.emit("message.delta", { sessionId, messageId: assistantId, delta: event.text });
          } else if (event.type === "tool_call") {
            calls.push({ callId: event.callId, name: event.name, input: event.input });
          } else if (event.type === "message_done") {
            usage = event.usage;
          }
        }
        break;
      } catch (err) {
        if (turn.abort.signal.aborted) {
          aborted = true;
          break;
        }
        if (attempt < MAX_PROVIDER_RETRIES && !emitted && isRetryableProviderError(err)) {
          const delayMs = PROVIDER_RETRY_BASE_MS * 2 ** attempt;
          this.emit("log", {
            level: "warn",
            message: `Provider error; retrying in ${delayMs}ms (attempt ${attempt + 2}/${MAX_PROVIDER_RETRIES + 1}): ${errorMessage(err)}`,
          });
          await abortableDelay(delayMs, turn.abort.signal);
          if (turn.abort.signal.aborted) {
            aborted = true;
            break;
          }
          continue;
        }
        throw err;
      }
    }

    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: "text", text });
    // An aborted step never executed its tool calls, so only persist the
    // partial text; an unanswered tool_call would corrupt the next turn's
    // provider history.
    if (!aborted) {
      for (const call of calls) {
        blocks.push({
          type: "tool_call",
          callId: call.callId,
          name: call.name,
          input: call.input,
        });
      }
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
      this.recordUsage(sessionId, usage);
    }

    return aborted ? null : { calls };
  }

  /**
   * Near the context window, replace the oldest messages with a running
   * summary. The full transcript stays on disk; only the model context is
   * compacted. Summaries are stored per session and extended incrementally.
   */
  private async buildContext(
    session: Session,
    history: Message[],
    apiKey: string,
  ): Promise<ProviderMessage[]> {
    const { config } = this.deps;
    const plan = splitForCompaction(history, config.maxContextTokens);
    if (!plan.needed) {
      return buildProviderMessages(history, config.maxContextTokens);
    }

    try {
      const summary = await this.extendSummary(session, plan.head, apiKey);
      this.emit("log", {
        level: "info",
        message: `Compacted ${plan.head.length} earlier messages in session ${session.id}.`,
      });
      return [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Summary of the earlier conversation (the full transcript is on disk):\n\n${summary}`,
            },
          ],
        },
        ...plan.tail.map((message) => ({ role: message.role, content: message.content })),
      ];
    } catch (err) {
      this.emit("log", {
        level: "warn",
        message: `Context compaction failed; falling back to trimming: ${errorMessage(err)}`,
      });
      return buildProviderMessages(history, config.maxContextTokens);
    }
  }

  private async extendSummary(session: Session, head: Message[], apiKey: string): Promise<string> {
    const { storage, config } = this.deps;
    const existing = storage.getSummary(session.id);
    const existingIndex = existing
      ? head.findIndex((message) => message.id === existing.throughMessageId)
      : -1;
    const fresh = existing && existingIndex >= 0 ? head.slice(existingIndex + 1) : head;
    let running = existing && existingIndex >= 0 ? existing.summary : "";

    if (fresh.length === 0 && running.length > 0) return running;

    const batchLimit = Math.max(1_000, Math.floor(config.maxContextTokens * 0.5));
    let batch: Message[] = [];
    let batchTokens = 0;

    const flush = async () => {
      if (batch.length === 0) return;
      running = await this.summarizeBatch(session, running, batch, apiKey);
      const last = batch[batch.length - 1] as Message;
      storage.setSummary(session.id, last.id, running, config.now());
      batch = [];
      batchTokens = 0;
    };

    for (const message of fresh) {
      const tokens = historyTokenCount([message]);
      if (batch.length > 0 && batchTokens + tokens > batchLimit) {
        await flush();
      }
      batch.push(message);
      batchTokens += tokens;
    }
    await flush();

    if (running.length === 0) throw new Error("summarizer returned no text");
    return running;
  }

  private async summarizeBatch(
    session: Session,
    running: string,
    batch: Message[],
    apiKey: string,
  ): Promise<string> {
    const { provider, config } = this.deps;
    const messages: ProviderMessage[] = [];
    if (running.length > 0) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: `Running summary so far:\n\n${running}` }],
      });
    }
    for (const message of batch) {
      messages.push({ role: message.role, content: compactBlocks(message.content) });
    }

    const system = [
      "You maintain a compact running summary of a long coding conversation.",
      "Preserve: user goals and constraints, decisions made, files and paths touched,",
      "code changes, tool outcomes and errors, unresolved questions, and next steps.",
      "Write prose, not JSON. Be dense but specific. Output only the updated summary.",
    ].join(" ");

    let text = "";
    let usage: Usage | null = null;
    for await (const event of provider.stream(
      {
        system,
        model: config.model,
        messages,
        tools: [],
        maxTokens: Math.min(2_048, config.maxTokens),
      },
      apiKey,
    )) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "message_done") usage = event.usage;
    }

    if (usage) this.recordUsage(session.id, usage);
    const summary = text.trim();
    if (summary.length === 0) throw new Error("summarizer returned no text");
    return summary;
  }

  private recordUsage(sessionId: string, usage: Usage): void {
    const { storage, provider, config } = this.deps;
    const price = provider.priceFor?.(config.model) ?? null;
    storage.appendUsage(
      {
        sessionId,
        provider: provider.name,
        model: config.model,
        usage,
        inputCostUsd: price ? (usage.inputTokens / 1_000_000) * price.inputPerMTok : null,
        outputCostUsd: price ? (usage.outputTokens / 1_000_000) * price.outputPerMTok : null,
      },
      config.now(),
    );
    this.emit("usage.updated", { sessionId, usage: storage.getSessionUsage(sessionId) });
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
      if (effect === "ask" && config.permissionMode === "auto") {
        effect = "allow";
      }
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

const HIDDEN_ENTRIES = new Set([".git", "node_modules"]);
const MAX_FILE_BYTES = 256_000;
const MAX_DIFF_BYTES = 1_000_000;
const MAX_PROVIDER_RETRIES = 2;
const PROVIDER_RETRY_BASE_MS = 500;
const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const RETRYABLE_ERROR_TEXT = [
  "rate limit",
  "too many requests",
  "overloaded",
  "temporarily unavailable",
  "timeout",
  "timed out",
  "econnreset",
  "econnrefused",
  "enotfound",
  "eai_again",
  "network error",
  "fetch failed",
  "socket hang up",
];

function isRetryableProviderError(err: unknown): boolean {
  const record =
    err !== null && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
  const status = Number(record?.["status"] ?? record?.["statusCode"] ?? 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const code = String(record?.["code"] ?? "").toUpperCase();
  if (RETRYABLE_ERROR_CODES.has(code)) return true;
  const message = errorMessage(err).toLowerCase();
  return RETRYABLE_ERROR_TEXT.some((needle) => message.includes(needle));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function compactBlocks(content: ContentBlock[]): ContentBlock[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: truncate(block.text, 8_000) };
    if (block.type === "tool_result") {
      return { ...block, content: truncate(block.content, 2_000) };
    }
    return block;
  });
}

const TOOL_INPUT_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "url",
  "query",
  "description",
  "prompt",
];

/** Parse a fully streamed tool-input JSON text, or null when incomplete. */
function parseToolInput(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * One-line preview for a live tool call: the command/path/pattern when the
 * input has a recognizable shape, otherwise a compact JSON snapshot.
 */
function toolInputDetail(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") return compactLine(input);
  if (typeof input !== "object") return compactLine(String(input));
  if (Array.isArray(input)) {
    const json = JSON.stringify(input);
    return json === "[]" ? null : compactLine(json);
  }
  const record = input as Record<string, unknown>;
  for (const key of TOOL_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      const text = compactLine(value);
      return key === "command" ? `$ ${text}` : text;
    }
  }
  try {
    const json = JSON.stringify(record);
    return json === "{}" ? null : compactLine(json);
  } catch {
    return null;
  }
}

/**
 * Best-effort preview while the arguments JSON is still streaming. Extracts
 * the first recognizable string value; hides raw `{"comm...` fragments.
 */
function partialToolInputDetail(raw: string): string | null {
  const parsed = parseToolInput(raw);
  if (parsed !== null) return toolInputDetail(parsed);
  const match =
    /"(command|path|file_path|filePath|pattern|url|query|description|prompt)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(
      raw,
    );
  if (match) {
    let value = match[2] ?? "";
    try {
      value = JSON.parse(`"${value}"`) as string;
    } catch {
      // Keep the raw partial value when the escapes are incomplete.
    }
    const text = compactLine(value);
    return match[1] === "command" ? `$ ${text}` : text;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
  return trimmed.length > 0 ? compactLine(trimmed) : null;
}

function compactLine(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}…` : oneLine;
}

function blocksText(content: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "tool_call") parts.push(`${block.name} ${JSON.stringify(block.input)}`);
    else if (block.type === "tool_result") parts.push(block.content);
  }
  return parts.join("\n");
}

function snippetAround(text: string, query: string, radius = 90): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1)
    return text
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, radius * 2);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + query.length + radius);
  const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`;
}

function renderMarkdown(session: Session, messages: Message[]): string {
  const results = new Map<string, ToolResultBlock>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result") results.set(block.callId, block);
    }
  }

  const lines: string[] = [
    `# ${session.title || "Untitled session"}`,
    "",
    `- Workdir: \`${session.workdir}\``,
    `- Created: ${session.createdAt}`,
    `- Session: \`${session.id}\``,
    "",
  ];

  for (const message of messages) {
    const blocks = message.content.filter((block) => block.type !== "tool_result");
    if (blocks.length === 0) continue;
    lines.push("---", "", `## ${message.role === "user" ? "User" : "Assistant"}`, "");
    for (const block of blocks) {
      if (block.type === "text") {
        lines.push(block.text, "");
      } else if (block.type === "tool_call") {
        lines.push(`**Tool call:** \`${block.name}\``, "", "```json");
        lines.push(JSON.stringify(block.input, null, 2), "```", "");
        const result = results.get(block.callId);
        if (result) {
          lines.push(
            `**Tool result${result.isError ? " (error)" : ""}:**`,
            "",
            "```",
            result.content,
            "```",
            "",
          );
        }
      }
    }
    if (message.usage) {
      lines.push(
        `_(${message.usage.inputTokens} input / ${message.usage.outputTokens} output tokens)_`,
        "",
      );
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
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
    case "config.setProvider":
      return engine.setProvider(p as CoreRequestMap["config.setProvider"]);
    case "config.setPermissionMode":
      return engine.setPermissionMode(p as CoreRequestMap["config.setPermissionMode"]);
    case "config.setBackend":
      return engine.setBackend(p as CoreRequestMap["config.setBackend"]);
    case "config.setOpenCodeModel":
      return engine.setOpenCodeModel(p as CoreRequestMap["config.setOpenCodeModel"]);
    case "opencode.status":
      return engine.openCodeStatus();
    case "opencode.refresh":
      return engine.refreshOpenCode(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.restart":
      return engine.restartOpenCode(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.account.activate":
      return engine.activateOpenCodeAccount(String(p["credentialId"] ?? ""));
    case "opencode.account.remove":
      return engine.removeOpenCodeAccount(String(p["credentialId"] ?? ""));
    case "opencode.models":
      return engine.listOpenCodeModels(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.login.start":
      return engine.startOpenCodeLogin(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.login.status":
      return engine.openCodeLoginStatus(p as unknown as CoreRequestMap["opencode.login.status"]);
    case "opencode.login.complete":
      return engine.completeOpenCodeLogin(
        p as unknown as CoreRequestMap["opencode.login.complete"],
      );
    case "opencode.login.cancel":
      return engine.cancelOpenCodeLogin(p as unknown as CoreRequestMap["opencode.login.cancel"]);
    case "models.list":
      return engine.listModels();
    case "usage.get":
      return engine.getUsage(p as CoreRequestMap["usage.get"]);
    case "session.search":
      return engine.searchSessions(p as CoreRequestMap["session.search"]);
    case "session.branch":
      return engine.branchSession(p as CoreRequestMap["session.branch"]);
    case "session.export":
      return engine.exportSession(p as CoreRequestMap["session.export"]);
    case "session.setOpenCodeModel":
      return engine.setSessionOpenCodeModel(
        p as unknown as CoreRequestMap["session.setOpenCodeModel"],
      );
    case "session.setBackend":
      return engine.setSessionBackend(p as unknown as CoreRequestMap["session.setBackend"]);
    case "files.list":
      return engine.listFiles(p as CoreRequestMap["files.list"]);
    case "files.read":
      return engine.readFile(p as CoreRequestMap["files.read"]);
    case "git.status":
      return engine.gitStatus(p as CoreRequestMap["git.status"]);
    case "git.diff":
      return engine.gitDiff(p as CoreRequestMap["git.diff"]);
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
