import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  CORE_VERSION,
  type AgentBackend,
  type ArtifactRef,
  type ArtifactSlice,
  type BtwHandoffMode,
  type BtwMessage,
  type BtwMode,
  type BtwThread,
  type CoreEvent,
  type CoreEventMap,
  type CoreEventName,
  type FileContent,
  type FileEntry,
  type GitDiff,
  type GitStatus,
  type McpElicitationRequest,
  type McpElicitationResponse,
  type McpServerConfig,
  type McpServerStatus,
  type McpToolInfo,
  type Message,
  type ModelInfo,
  type OpenCodeLoginAttempt,
  type OpenCodeLoginState,
  type OpenCodeStatus,
  type PermissionMode,
  type Project,
  type Session,
  type SessionExportFormat,
  type SessionMcpServer,
  type SessionMetrics,
  type SessionSearchHit,
  type SessionUsage,
  type SkillInfo,
  type TaskState,
  type UsageBreakdown,
} from "@jd/contracts";
import type { LlmProvider } from "@jd/providers";
import type { OpenCodeHost } from "@jd/opencode";
import type { McpHost } from "@jd/mcp";
import type { Storage } from "@jd/storage";
import { formatBtwInjectHandoff, formatBtwSummaryHandoff } from "./btw";
import { createReadArtifactTool, normalizeTaskState, sliceArtifact } from "./continuity";
import { NativeRunner } from "./native-runner";
import { OpenCodeRunner } from "./opencode-runner";
import type { RunnerContext, TurnRunner } from "./runner";
import { discoverSkills, loadSkillDocument } from "./skills";
import { EngineError, type SecretsProvider, type Tool } from "./types";
import { errorMessage, newId, openExternalUrl } from "./util";
import {
  blocksText,
  exportSessionToWorkdir,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  listWorkspaceFiles,
  readWorkspaceFile,
  snippetAround,
} from "./workspace";

export { dispatchCommand } from "./dispatch";
export type { PermissionReply, RunnerContext, TurnRunner } from "./runner";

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
  /** Emit dev-only per-request context inspection events and logs. */
  inspectContext?: boolean;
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
    inspectContext: process.env["JD_INSPECT_CONTEXT"] === "1",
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
  /** Optional extra backend runners (e.g. future Claude Code / Codex backends). */
  extraRunners?: TurnRunner[];
  /** Swap providers (main persists the choice and returns the new wiring). */
  setProvider?: (provider: string) => {
    provider: LlmProvider;
    model: string;
    secretKey: string;
  };
  /** MCP host (Phase 3); its tools merge into the loop under a prefix. */
  mcp?: McpHost;
}

interface ActiveTurn {
  abort: AbortController;
  runner: TurnRunner;
}

interface ActiveBtwTurn {
  sessionId: string;
  abort: AbortController;
  done: Promise<void>;
}

/**
 * The agent engine. Owns sessions, backend runner routing, and the event
 * stream. Transport-agnostic: the stdio protocol, tests, and (later) a
 * CLI all drive the same methods.
 */
export class Engine {
  private readonly listeners = new Set<(event: CoreEvent) => void>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly activeBtw = new Map<string, ActiveBtwTurn>();
  private readonly runners = new Map<AgentBackend, TurnRunner>();
  private readonly nativeRunner: NativeRunner;

  constructor(private readonly deps: EngineDeps) {
    const baseContext: RunnerContext = {
      storage: deps.storage,
      emit: (event, params) => this.emit(event, params),
      onTurnFinished: (sessionId) => {
        this.active.delete(sessionId);
      },
    };

    this.nativeRunner = new NativeRunner({
      ...baseContext,
      secrets: deps.secrets,
      getProvider: () => this.deps.provider,
      getConfig: () => this.deps.config,
      getTools: (sessionId) => this.toolsForSession(sessionId),
      getBaseNativeTools: () => new Map(this.deps.tools),
      getNativeToolNames: () => new Set([...this.deps.tools.keys(), "read_artifact"]),
      onBtwTurnFinished: (threadId) => {
        this.activeBtw.delete(threadId);
      },
    });
    const openCodeRunner = new OpenCodeRunner({
      ...baseContext,
      getConfig: () => this.deps.config,
      getHost: () => this.deps.opencode,
    });

    this.registerRunner(this.nativeRunner);
    this.registerRunner(openCodeRunner);
    for (const runner of deps.extraRunners ?? []) {
      this.registerRunner(runner);
    }

    this.deps.mcp?.onStatus((status) => this.emit("mcp.status", { status }));
    this.deps.mcp?.onElicitation((request: McpElicitationRequest) =>
      this.emit("mcp.elicitation.requested", { request }),
    );
    this.deps.mcp?.onElicitationResolved((requestId) =>
      this.emit("mcp.elicitation.resolved", { requestId }),
    );
    this.deps.opencode?.onStatus((status) => this.emit("opencode.status", { status }));
    this.deps.opencode?.onEvent((event) => openCodeRunner.handleEvent(event));
  }

  registerRunner(runner: TurnRunner): void {
    this.runners.set(runner.backend, runner);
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

  listProjects(): { projects: Project[] } {
    return { projects: this.deps.storage.listProjects() };
  }

  createProject(params: { name?: string; workdir: string }): Project {
    const workdir = canonicalProjectWorkdir(params.workdir);
    return this.ensureProject(workdir, params.name);
  }

  deleteProject(params: { projectId: string }): { ok: true } {
    const project = this.deps.storage.getProject(params.projectId);
    if (!project) throw new EngineError("unknown_project", `Unknown project: ${params.projectId}`);
    for (const session of this.deps.storage.listSessions()) {
      if (session.projectId === project.id) {
        this.abortTurn({ sessionId: session.id });
        this.abortBtwForSession(session.id);
      }
    }
    this.deps.storage.deleteProject(project.id);
    this.emit("project.deleted", { projectId: project.id });
    return { ok: true };
  }

  createSession(params: { projectId?: string; workdir?: string; title?: string }): Session {
    const project =
      params.projectId !== undefined
        ? this.deps.storage.getProject(params.projectId)
        : this.ensureProject(
            canonicalProjectWorkdir(params.workdir ?? this.deps.defaultWorkdir ?? process.cwd()),
          );
    if (!project) {
      throw new EngineError("unknown_project", `Unknown project: ${params.projectId}`);
    }
    const session = this.deps.storage.createSession({
      id: newId(),
      projectId: project.id,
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
    this.nativeRunner.replayPendingPermissions(session.id);
    return result;
  }

  deleteSession(params: { sessionId: string }): { ok: true } {
    this.abortTurn(params);
    this.abortBtwForSession(params.sessionId);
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
    const runner = this.runners.get(session.backend) ?? this.nativeRunner;
    const abort = new AbortController();
    this.active.set(session.id, { abort, runner });
    // Fire-and-forget: the turn's lifecycle is fully reported via events.
    void runner.runTurn(session, params.content, abort);
    return { ok: true };
  }

  abortTurn(params: { sessionId: string }): { ok: true } {
    const turn = this.active.get(params.sessionId);
    if (!turn) return { ok: true };
    const wasAborted = turn.abort.signal.aborted;
    turn.abort.abort();
    turn.runner.abortSession(params.sessionId);
    if (!wasAborted) {
      this.recordAbortMetric(params.sessionId);
    }
    return { ok: true };
  }

  respondPermission(params: { requestId: string; decision: "allow" | "deny"; remember: boolean }): {
    ok: true;
  } {
    for (const runner of this.runners.values()) {
      if (runner.respondPermission(params)) {
        return { ok: true };
      }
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
    if (!this.runners.has(params.backend)) {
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
    if (!this.runners.has(params.backend)) {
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
      projectId: source.projectId,
      title: `${source.title || "Session"} (branch)`,
      now,
    });
    const artifactIdMap = new Map<string, string>();
    for (const ref of this.deps.storage.listArtifacts(source.id)) {
      const full = this.deps.storage.getArtifactContent(source.id, ref.id);
      if (!full) continue;
      const copiedId = newId();
      this.deps.storage.saveArtifact({
        id: copiedId,
        sessionId: session.id,
        toolName: full.ref.toolName,
        content: full.content,
        preview: full.ref.preview,
        createdAt: full.ref.createdAt,
      });
      artifactIdMap.set(ref.id, copiedId);
    }
    for (const message of messages.slice(0, index + 1)) {
      const content =
        artifactIdMap.size === 0
          ? message.content
          : message.content.map((block) => {
              if (block.type !== "tool_result") return block;
              let rewritten = block.content;
              for (const [oldId, copiedId] of artifactIdMap) {
                rewritten = rewritten.replaceAll(`artifact id=${oldId}`, `artifact id=${copiedId}`);
              }
              return rewritten === block.content ? block : { ...block, content: rewritten };
            });
      this.deps.storage.appendMessage({ ...message, id: newId(), sessionId: session.id, content });
    }
    for (const entry of this.deps.storage.getSessionMcpServers(source.id)) {
      this.deps.storage.setSessionMcpServer(session.id, entry.server, true, entry.tools);
    }
    for (const skillId of this.deps.storage.getSessionSkills(source.id)) {
      this.deps.storage.setSessionSkill(session.id, skillId, true);
    }
    const sourceTaskState = this.deps.storage.getTaskState(source.id);
    if (sourceTaskState) {
      this.deps.storage.setTaskState(session.id, { ...sourceTaskState, updatedAt: now });
    }
    this.emit("session.created", { session });
    this.emit("session.updated", { session });
    return { session };
  }

  exportSession(params: { sessionId: string; format: SessionExportFormat }): { path: string } {
    const session = this.requireSession(params.sessionId);
    const messages = this.deps.storage.listMessages(session.id);
    return exportSessionToWorkdir(session, messages, params.format, this.deps.config.now());
  }

  listFiles(params: { sessionId: string; path?: string }): { entries: FileEntry[] } {
    const session = this.requireSession(params.sessionId);
    return listWorkspaceFiles(session.workdir, params.path);
  }

  readFile(params: { sessionId: string; path: string }): FileContent {
    const session = this.requireSession(params.sessionId);
    return readWorkspaceFile(session.workdir, params.path);
  }

  async gitStatus(params: { sessionId: string }): Promise<{ status: GitStatus }> {
    const session = this.requireSession(params.sessionId);
    return getWorkspaceGitStatus(session.workdir);
  }

  async gitDiff(params: { sessionId: string; path: string; staged: boolean }): Promise<GitDiff> {
    const session = this.requireSession(params.sessionId);
    return getWorkspaceGitDiff(session.workdir, params.path, params.staged);
  }

  mcpList(): { servers: McpServerStatus[] } {
    return { servers: this.deps.mcp?.list() ?? [] };
  }

  mcpToolsList(params?: { server?: string }): { tools: McpToolInfo[] } {
    if (!this.deps.mcp) return { tools: [] };
    if (typeof this.deps.mcp.catalog === "function") {
      return { tools: this.deps.mcp.catalog(params?.server) };
    }
    const items: McpToolInfo[] = [];
    for (const [prefixedName, tool] of this.deps.mcp.tools()) {
      const server = prefixedName.split(/__|_/, 1)[0] ?? "";
      if (params?.server !== undefined && server !== params.server) continue;
      items.push({ server, name: prefixedName, prefixedName, description: tool.description });
    }
    return { tools: items };
  }

  getSessionMcp(params: { sessionId: string }): { servers: SessionMcpServer[] } {
    const session = this.requireSession(params.sessionId);
    return { servers: this.deps.storage.getSessionMcpServers(session.id) };
  }

  setSessionMcp(params: {
    sessionId: string;
    server: string;
    enabled: boolean;
    tools?: string[] | null;
  }): { servers: SessionMcpServer[] } {
    const session = this.requireSession(params.sessionId);
    const server = params.server.trim();
    if (server.length === 0) {
      throw new EngineError("invalid_server", "MCP server name must not be empty");
    }
    const servers = this.deps.storage.setSessionMcpServer(
      session.id,
      server,
      params.enabled,
      params.tools,
    );
    this.emit("session.mcp.updated", { sessionId: session.id, servers });
    return { servers };
  }

  listSkills(params: { sessionId: string }): { skills: SkillInfo[]; activeSkillIds: string[] } {
    const session = this.requireSession(params.sessionId);
    const skills = discoverSkills(session.workdir);
    const availableIds = new Set(skills.map((skill) => skill.id));
    const activeSkillIds = this.deps.storage
      .getSessionSkills(session.id)
      .filter((id) => availableIds.has(id));
    return { skills, activeSkillIds };
  }

  setSessionSkill(params: { sessionId: string; skillId: string; active: boolean }): {
    activeSkillIds: string[];
  } {
    const session = this.requireSession(params.sessionId);
    const skillId = params.skillId.trim();
    if (skillId.length === 0) {
      throw new EngineError("invalid_skill", "Skill id must not be empty");
    }
    if (params.active && !loadSkillDocument(session.workdir, skillId)) {
      throw new EngineError("unknown_skill", `Unknown workspace skill: ${skillId}`);
    }
    const activeSkillIds = this.deps.storage.setSessionSkill(session.id, skillId, params.active);
    this.emit("session.skills.updated", { sessionId: session.id, activeSkillIds });
    return { activeSkillIds };
  }

  getTaskState(params: { sessionId: string }): { taskState: TaskState | null } {
    const session = this.requireSession(params.sessionId);
    return { taskState: this.deps.storage.getTaskState(session.id) };
  }

  setTaskState(params: { sessionId: string; taskState: Partial<Omit<TaskState, "updatedAt">> }): {
    taskState: TaskState;
  } {
    const session = this.requireSession(params.sessionId);
    const taskState = normalizeTaskState(params.taskState, this.deps.config.now());
    this.deps.storage.setTaskState(session.id, taskState);
    this.emit("session.taskState.updated", { sessionId: session.id, taskState });
    return { taskState };
  }

  listArtifacts(params: { sessionId: string }): { artifacts: ArtifactRef[] } {
    const session = this.requireSession(params.sessionId);
    return { artifacts: this.deps.storage.listArtifacts(session.id) };
  }

  readArtifact(params: {
    sessionId: string;
    artifactId: string;
    offset?: number;
    limit?: number;
    query?: string;
  }): ArtifactSlice {
    const session = this.requireSession(params.sessionId);
    const found = this.deps.storage.getArtifactContent(session.id, params.artifactId);
    if (!found) {
      throw new EngineError("unknown_artifact", `No artifact with id: ${params.artifactId}`);
    }
    return sliceArtifact(found.ref, found.content, {
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.query !== undefined ? { query: params.query } : {}),
    });
  }

  // ---- BTW side conversations (Phase 5, Native-only) ----

  listBtwThreads(params: { sessionId: string }): { threads: BtwThread[] } {
    const session = this.requireSession(params.sessionId);
    return { threads: this.deps.storage.listBtwThreads(session.id) };
  }

  createBtwThread(params: { sessionId: string; mode: BtwMode; title?: string }): BtwThread {
    const session = this.requireNativeSession(params.sessionId);
    if (params.mode !== "aside" && params.mode !== "tangent" && params.mode !== "ask") {
      throw new EngineError("invalid_btw_mode", `Unsupported BTW mode: ${String(params.mode)}`);
    }
    const thread = this.deps.storage.createBtwThread({
      id: newId(),
      sessionId: session.id,
      mode: params.mode,
      ...(params.title !== undefined ? { title: params.title } : {}),
      now: this.deps.config.now(),
    });
    this.emit("btw.created", { thread });
    return thread;
  }

  openBtwThread(params: { threadId: string }): {
    thread: BtwThread;
    messages: BtwMessage[];
    turnActive: boolean;
  } {
    const thread = this.requireBtwThread(params.threadId);
    this.nativeRunner.replayPendingPermissions(thread.sessionId);
    return {
      thread,
      messages: this.deps.storage.listBtwMessages(thread.id),
      turnActive: this.activeBtw.has(thread.id),
    };
  }

  sendBtwMessage(params: { threadId: string; content: string }): { ok: true } {
    const thread = this.requireBtwThread(params.threadId);
    const session = this.requireNativeSession(thread.sessionId);
    if (this.activeBtw.has(thread.id)) {
      throw new EngineError(
        "turn_in_progress",
        "A BTW turn is already running in this thread. Abort it first.",
      );
    }
    const abort = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.activeBtw.set(thread.id, { sessionId: session.id, abort, done });
    void this.nativeRunner.runBtwTurn(session, thread, params.content, abort).finally(resolveDone);
    return { ok: true };
  }

  abortBtwTurn(params: { threadId: string }): { ok: true } {
    const turn = this.activeBtw.get(params.threadId);
    if (!turn) return { ok: true };
    const wasAborted = turn.abort.signal.aborted;
    turn.abort.abort();
    this.nativeRunner.abortBtwThread(params.threadId);
    if (!wasAborted) {
      this.recordAbortMetric(turn.sessionId);
    }
    return { ok: true };
  }

  private recordAbortMetric(sessionId: string): void {
    try {
      this.deps.storage.incrementSessionMetric(sessionId, "aborts", this.deps.config.now());
    } catch (err) {
      this.emit("log", {
        level: "warn",
        message: `Failed to record abort metric: ${errorMessage(err)}`,
      });
    }
  }

  async clearBtwThread(params: { threadId: string }): Promise<{ ok: true }> {
    const thread = this.requireBtwThread(params.threadId);
    const running = this.activeBtw.get(thread.id);
    if (running) {
      this.abortBtwTurn({ threadId: thread.id });
      await running.done;
    }
    this.deps.storage.clearBtwMessages(thread.id, this.deps.config.now());
    this.emit("btw.cleared", { sessionId: thread.sessionId, threadId: thread.id });
    return { ok: true };
  }

  async deleteBtwThread(params: { threadId: string }): Promise<{ ok: true }> {
    const thread = this.requireBtwThread(params.threadId);
    const running = this.activeBtw.get(thread.id);
    if (running) {
      this.abortBtwTurn({ threadId: thread.id });
      await running.done;
    }
    this.deps.storage.deleteBtwThread(thread.id);
    this.emit("btw.deleted", { sessionId: thread.sessionId, threadId: thread.id });
    return { ok: true };
  }

  async handoffBtwThread(params: {
    threadId: string;
    mode: BtwHandoffMode;
  }): Promise<{ message: Message }> {
    const thread = this.requireBtwThread(params.threadId);
    const session = this.requireNativeSession(thread.sessionId);
    if (params.mode !== "summarize" && params.mode !== "inject") {
      throw new EngineError(
        "invalid_handoff_mode",
        `Unsupported BTW handoff mode: ${String(params.mode)}`,
      );
    }
    const messages = this.deps.storage.listBtwMessages(thread.id);
    if (messages.length === 0) {
      throw new EngineError("btw_empty", "Nothing to hand off from an empty BTW thread.");
    }

    const text =
      params.mode === "summarize"
        ? formatBtwSummaryHandoff(
            thread,
            await this.nativeRunner.summarizeBtwThread(session, thread, messages),
          )
        : formatBtwInjectHandoff(thread, messages);

    const handoffMessage: Message = {
      id: newId(),
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text }],
      createdAt: this.deps.config.now(),
      usage: null,
    };
    this.deps.storage.appendMessage(handoffMessage);
    this.emit("message.completed", { sessionId: session.id, message: handoffMessage });
    return { message: handoffMessage };
  }

  getSessionMetrics(params: { sessionId: string }): { metrics: SessionMetrics } {
    const session = this.requireSession(params.sessionId);
    return { metrics: this.deps.storage.getSessionMetrics(session.id) };
  }

  private abortBtwForSession(sessionId: string): void {
    for (const [threadId, turn] of this.activeBtw) {
      if (turn.sessionId !== sessionId) continue;
      turn.abort.abort();
      this.nativeRunner.abortBtwThread(threadId);
    }
  }

  private requireNativeSession(sessionId: string): Session {
    const session = this.requireSession(sessionId);
    if (session.backend !== "native") {
      throw new EngineError(
        "unsupported_backend",
        "BTW side conversations are only supported for Native sessions.",
      );
    }
    return session;
  }

  private requireBtwThread(threadId: string): BtwThread {
    const thread = this.deps.storage.getBtwThread(threadId);
    if (!thread) throw new EngineError("unknown_btw_thread", `No BTW thread with id: ${threadId}`);
    return thread;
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

  private ensureProject(workdir: string, name?: string): Project {
    const existing = this.deps.storage.getProjectByWorkdir(workdir);
    if (existing) return existing;
    const project = this.deps.storage.createProject({
      id: newId(),
      name: name?.trim() || path.basename(workdir),
      workdir,
      now: this.deps.config.now(),
    });
    this.emit("project.created", { project });
    return project;
  }

  /**
   * Build the request-included tool set for a session.
   * Native tools are always included and win name collisions.
   * Configured MCP servers contribute zero tools unless explicitly enabled
   * for this session, and may further restrict disclosure to selected tools.
   */
  private toolsForSession(sessionId: string): Map<string, Tool> {
    const merged = new Map(this.deps.tools);
    if (!merged.has("read_artifact") && this.deps.storage.hasArtifacts(sessionId)) {
      merged.set(
        "read_artifact",
        createReadArtifactTool(sessionId, this.deps.storage, this.deps.config.toolResultCap),
      );
    }
    const mcp = this.deps.mcp;
    if (!mcp) return merged;

    const enabledServers = this.deps.storage.getSessionMcpServers(sessionId);
    if (enabledServers.length === 0) return merged;

    for (const entry of enabledServers) {
      const serverTools =
        typeof mcp.toolsForServer === "function"
          ? mcp.toolsForServer(entry.server)
          : new Map(
              [...mcp.tools()].filter(
                ([name]) =>
                  name.startsWith(`${entry.server}__`) || name.startsWith(`${entry.server}_`),
              ),
            );

      let allowedPrefixed: Set<string> | null = null;
      if (entry.tools !== null) {
        allowedPrefixed = new Set<string>();
        const catalog = typeof mcp.catalog === "function" ? mcp.catalog(entry.server) : [];
        if (catalog.length > 0) {
          const prefixedByRaw = new Map<string, string>();
          const knownPrefixed = new Set<string>();
          for (const info of catalog) {
            prefixedByRaw.set(info.name, info.prefixedName);
            knownPrefixed.add(info.prefixedName);
          }
          for (const selected of entry.tools) {
            const byRaw = prefixedByRaw.get(selected);
            if (byRaw !== undefined) {
              allowedPrefixed.add(byRaw);
            } else if (knownPrefixed.has(selected)) {
              allowedPrefixed.add(selected);
            }
          }
        } else {
          const requested = new Set(entry.tools);
          for (const name of serverTools.keys()) {
            const stripped = name.startsWith(`${entry.server}__`)
              ? name.slice(entry.server.length + 2)
              : name.startsWith(`${entry.server}_`)
                ? name.slice(entry.server.length + 1)
                : name;
            if (requested.has(name) || requested.has(stripped)) {
              allowedPrefixed.add(name);
            }
          }
        }
      }

      for (const [name, tool] of serverTools) {
        if (allowedPrefixed !== null && !allowedPrefixed.has(name)) {
          continue;
        }
        if (!merged.has(name)) merged.set(name, tool);
      }
    }
    return merged;
  }

  private requireSession(sessionId: string): Session {
    const session = this.deps.storage.getSession(sessionId);
    if (!session) throw new EngineError("unknown_session", `No session with id: ${sessionId}`);
    return session;
  }
}

function canonicalProjectWorkdir(workdir: string): string {
  if (!path.isAbsolute(workdir)) {
    throw new EngineError("invalid_workdir", "Project workdir must be an absolute directory path");
  }
  try {
    const canonical = realpathSync(workdir);
    if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
    return canonical;
  } catch {
    throw new EngineError(
      "invalid_workdir",
      `Project workdir is not a readable directory: ${workdir}`,
    );
  }
}
