/**
 * Shared contract for the jd-harness UI ⇄ core protocol.
 *
 * The core engine is transport-agnostic: it exposes typed methods and
 * emits typed events. The shell (Tauri) relays JSON Lines over stdio
 * between the webview and the core using these shapes.
 */

export const CORE_VERSION = "0.7.0";
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Domain model
// ---------------------------------------------------------------------------

export type Role = "user" | "assistant";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  callId: string;
  name: string;
  input: unknown;
}

export interface ToolResultBlock {
  type: "tool_result";
  callId: string;
  content: string;
  isError: boolean;
}

export type ContentBlock = TextBlock | ToolCallBlock | ToolResultBlock;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface Message {
  id: string;
  sessionId: string;
  role: Role;
  content: ContentBlock[];
  createdAt: string;
  usage: Usage | null;
}

export interface Project {
  id: string;
  name: string;
  workdir: string;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  projectId: string;
  title: string;
  /** Derived from the owning project; never independently persisted. */
  workdir: string;
  backend: AgentBackend;
  cliModel?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  turns: number;
}

/** Per-session operational measurements for daily-driver evaluation (Phase 6). */
export interface SessionMetrics {
  sessionId: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  compactions: number;
  retries: number;
  permissionPrompts: number;
  permissionDenials: number;
  aborts: number;
  /** Total manual user interventions (permission prompts + turn aborts). */
  manualInterventions: number;
  updatedAt: string | null;
}

export interface ContextCategoryMetrics {
  tokens: number;
  chars: number;
  count: number;
}

/** Per-request Native context breakdown emitted for development inspection. */
export interface ContextReport {
  sessionId: string;
  step: number;
  model: string;
  maxContextTokens: number;
  totalTokens: number;
  categories: {
    systemInstructions: ContextCategoryMetrics;
    nativeSchemas: ContextCategoryMetrics;
    mcpSchemas: ContextCategoryMetrics;
    activeSkills: ContextCategoryMetrics;
    history: ContextCategoryMetrics;
    toolResults: ContextCategoryMetrics;
    retrievedTaskState: ContextCategoryMetrics;
  };
  nativeTools: string[];
  mcpTools: string[];
}

export type ToolCallState = "pending" | "running" | "done" | "failed" | "denied";

export interface ToolCallInfo {
  callId: string;
  sessionId: string;
  name: string;
  input: unknown;
  state: ToolCallState;
  result: string | null;
  isError: boolean;
  durationMs: number | null;
  /** Live one-line preview while the tool input or command is streaming. */
  detail?: string | null;
}

/** Live turn phase reported by external agents (OpenCode). */
export interface TurnStatusInfo {
  status: "thinking" | "busy" | "retry";
  message: string | null;
  attempt: number | null;
}

/** A model a provider can route to (for the UI picker). */
export interface ModelInfo {
  id: string;
  name: string;
  contextLength: number | null;
  /** USD per million input tokens, when known. */
  inputPricePerMTok: number | null;
  /** USD per million output tokens, when known. */
  outputPricePerMTok: number | null;
}

export type CliBackend = "codex" | "claude" | "antigravity";
export type AgentBackend = "native" | "opencode" | CliBackend;

export interface CliStatus {
  available: boolean;
  authenticated: boolean | null;
  version: string | null;
  models: ModelInfo[];
  error: string | null;
}

export interface OpenCodeProviderStatus {
  id: string;
  name: string;
  authenticated: boolean;
}

export interface OpenCodeAccount {
  id: string;
  provider: string;
  label: string;
  method: string;
  active: boolean;
}

export interface OpenCodeStatus {
  available: boolean;
  version: string | null;
  binary: string | null;
  authenticated: boolean;
  running: boolean;
  serverUrl: string | null;
  error: string | null;
  providers: OpenCodeProviderStatus[];
  accounts: OpenCodeAccount[];
  modelCount: number;
}

export interface OpenCodeLoginAttempt {
  attemptId: string;
  url: string;
  instructions: string;
  mode: "auto" | "code";
  paste: boolean;
}

export interface OpenCodeLoginState {
  status: "pending" | "complete" | "failed" | "expired";
  message: string | null;
}

export interface UsageModelBreakdown {
  provider: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  /** Known cost in USD; unpriced turns are excluded from the sum. */
  costUsd: number;
  unpricedTurns: number;
}

export interface UsageBreakdown {
  sessionId: string;
  title: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  unpricedTurns: number;
  byModel: UsageModelBreakdown[];
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  messageId: string;
  role: Role;
  snippet: string;
  createdAt: string;
}

export type SessionExportFormat = "markdown" | "json";

// ---------------------------------------------------------------------------
// Filesystem browser (right-hand file/code panel)
// ---------------------------------------------------------------------------

export interface FileEntry {
  name: string;
  /** Path relative to the session workdir, using forward slashes. */
  path: string;
  type: "file" | "directory";
  size: number | null;
}

export interface FileContent {
  path: string;
  content: string;
  truncated: boolean;
  binary: boolean;
}

export interface GitFileChange {
  path: string;
  /** Index status character from git porcelain (X). */
  indexStatus: string;
  /** Worktree status character from git porcelain (Y). */
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatus {
  available: boolean;
  isRepo: boolean;
  branch: string | null;
  files: GitFileChange[];
  error: string | null;
}

export interface GitDiff {
  path: string;
  diff: string;
  staged: boolean;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Tools (native and MCP-bridged tools share this shape)
// ---------------------------------------------------------------------------

export interface ToolContext {
  workdir: string;
  signal: AbortSignal;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema describing the input object. */
  inputSchema: Record<string, unknown>;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// MCP (Phase 3: stdio + Streamable HTTP servers, OAuth, elicitation)
// ---------------------------------------------------------------------------

export type McpTransport = "stdio" | "http";

export interface McpStdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpConfig {
  url: string;
  /** `oauth` runs the authorization-code + PKCE flow; default is no auth. */
  auth?: "none" | "oauth";
  /** Extra non-secret headers sent with every request. */
  headers?: Record<string, string>;
  /**
   * Optional hosted Client ID Metadata Document (CIMD) URL. When the
   * authorization server advertises support, it is used as the client_id;
   * otherwise the SDK falls back to dynamic registration.
   */
  clientMetadataUrl?: string;
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig;

export function isStdioServerConfig(config: McpServerConfig): config is McpStdioConfig {
  return typeof (config as McpStdioConfig).command === "string";
}

export function isHttpServerConfig(config: McpServerConfig): config is McpHttpConfig {
  return typeof (config as McpHttpConfig).url === "string";
}

export function mcpTransportOf(config: McpServerConfig): McpTransport {
  return isHttpServerConfig(config) ? "http" : "stdio";
}

export type McpServerState = "starting" | "connected" | "auth_required" | "failed" | "stopped";

export interface McpServerStatus {
  name: string;
  transport: McpTransport;
  state: McpServerState;
  error: string | null;
  toolCount: number;
  /** Authorization URL waiting for the user, when state is `auth_required`. */
  authUrl: string | null;
}

/** Catalog metadata for a configured MCP tool (lives outside the conversation). */
export interface McpToolInfo {
  server: string;
  /** Original tool name exposed by the MCP server. */
  name: string;
  /** Prefixed tool name used when disclosed into a Native request. */
  prefixedName: string;
  description: string;
}

/** Per-session MCP enablement record. `tools: null` discloses all tools from the server. */
export interface SessionMcpServer {
  server: string;
  tools: string[] | null;
}

/** Metadata for a workspace skill under `.agents/skills/<id>/SKILL.md`. */
export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  /** Workspace-relative path to SKILL.md. */
  path: string;
}

/** Structured, resumable task state complementing rolling summaries (Phase 4). */
export interface TaskState {
  goals: string[];
  constraints: string[];
  decisions: string[];
  relevantFiles: string[];
  checks: string[];
  openErrors: string[];
  nextSteps: string[];
  updatedAt: string;
}

/** Metadata and bounded preview for a persisted large tool output. */
export interface ArtifactRef {
  id: string;
  sessionId: string;
  toolName: string;
  totalChars: number;
  totalLines: number;
  preview: string;
  createdAt: string;
}

/** Bounded slice returned by selective artifact retrieval. */
export interface ArtifactSlice {
  id: string;
  toolName: string;
  totalChars: number;
  totalLines: number;
  offset: number;
  limit: number;
  content: string;
  hasMore: boolean;
}

/** Mode for a Native-only BTW side conversation (Phase 5). */
export type BtwMode = "aside" | "tangent" | "ask";

/** Explicit handoff strategy from a BTW thread back into the main session. */
export type BtwHandoffMode = "summarize" | "inject";

/** A persisted BTW side thread linked to a parent Native session. */
export interface BtwThread {
  id: string;
  sessionId: string;
  mode: BtwMode;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** A message stored inside a BTW thread, isolated from the main session transcript. */
export interface BtwMessage {
  id: string;
  threadId: string;
  role: Role;
  content: ContentBlock[];
  createdAt: string;
  usage: Usage | null;
}

/** A form/URL prompt sent by a server mid-tool-call (MRTR). */
export interface McpElicitationRequest {
  requestId: string;
  server: string;
  message: string;
  mode: "form" | "url";
  /** Flat JSON Schema object for form mode; null for URL mode. */
  requestedSchema: Record<string, unknown> | null;
  /** URL to open for URL mode; null for form mode. */
  url: string | null;
  elicitationId: string | null;
}

export type McpElicitationAction = "accept" | "decline" | "cancel";

export interface McpElicitationResponse {
  requestId: string;
  action: McpElicitationAction;
  /** Form values when accepting form mode. */
  content?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export type PermissionEffect = "allow" | "deny" | "ask";

/** Global posture: ask per call, or auto-approve everything not explicitly denied. */
export type PermissionMode = "ask" | "auto";

export interface PermissionRule {
  /** Exact tool name, or "*" for any tool. */
  tool: string;
  /**
   * Argument prefix that scopes the rule (bash command prefix, file path
   * prefix, URL origin). Null means the rule applies to the whole tool.
   */
  pattern: string | null;
  effect: PermissionEffect;
  scope: "global" | "project";
  createdAt: string;
}

export interface PermissionRequest {
  requestId: string;
  sessionId: string;
  call: {
    callId: string;
    name: string;
    input: unknown;
  };
}

// ---------------------------------------------------------------------------
// Commands (UI → core), relayed by the shell
// ---------------------------------------------------------------------------

export interface CoreRequestMap {
  "cli.status": { backend: CliBackend };
  "session.setCliModel": { sessionId: string; model: string };
  "project.list": Record<string, never>;
  "project.create": { name?: string; workdir: string };
  "project.delete": { projectId: string };
  "session.create": { projectId?: string; workdir?: string; title?: string };
  "session.list": Record<string, never>;
  "session.open": { sessionId: string };
  "session.delete": { sessionId: string };
  "message.send": { sessionId: string; content: string };
  "turn.abort": { sessionId: string };
  "permission.respond": {
    requestId: string;
    decision: "allow" | "deny";
    remember: boolean;
  };
  "config.get": Record<string, never>;
  "config.setModel": { model: string };
  "config.setProvider": { provider: string };
  "config.setPermissionMode": { mode: PermissionMode };
  "config.setBackend": { backend: AgentBackend };
  "config.setOpenCodeModel": { model: string };
  "models.list": Record<string, never>;
  "opencode.status": Record<string, never>;
  "opencode.refresh": { directory?: string };
  "opencode.restart": { directory?: string };
  "opencode.account.activate": { credentialId: string };
  "opencode.account.remove": { credentialId: string };
  "opencode.models": { directory?: string };
  "opencode.login.start": { directory?: string };
  "opencode.login.status": { attemptId: string; directory?: string };
  "opencode.login.complete": { attemptId: string; code?: string; directory?: string };
  "opencode.login.cancel": { attemptId: string; directory?: string };
  "usage.get": { sessionId?: string };
  "session.search": { query: string };
  "session.branch": { sessionId: string; messageId?: string };
  "session.export": { sessionId: string; format: SessionExportFormat };
  "session.setOpenCodeModel": { sessionId: string; model: string };
  "session.setBackend": { sessionId: string; backend: AgentBackend };
  "files.list": { sessionId: string; path?: string };
  "files.read": { sessionId: string; path: string };
  "git.status": { sessionId: string };
  "git.diff": { sessionId: string; path: string; staged: boolean };
  "mcp.servers.list": Record<string, never>;
  "mcp.tools.list": { server?: string };
  "mcp.server.add": { name: string; config: McpServerConfig };
  "mcp.server.remove": { name: string };
  "mcp.server.restart": { name: string };
  "mcp.server.authorize": { name: string };
  "mcp.elicitation.respond": McpElicitationResponse;
  "session.mcp.get": { sessionId: string };
  "session.mcp.set": {
    sessionId: string;
    server: string;
    enabled: boolean;
    tools?: string[] | null;
  };
  "skills.list": { sessionId: string };
  "session.skills.set": { sessionId: string; skillId: string; active: boolean };
  "session.taskState.get": { sessionId: string };
  "session.taskState.set": { sessionId: string; taskState: Partial<Omit<TaskState, "updatedAt">> };
  "session.artifacts.list": { sessionId: string };
  "session.artifact.read": {
    sessionId: string;
    artifactId: string;
    offset?: number;
    limit?: number;
    query?: string;
  };
  "btw.list": { sessionId: string };
  "btw.create": { sessionId: string; mode: BtwMode; title?: string };
  "btw.open": { threadId: string };
  "btw.send": { threadId: string; content: string };
  "btw.abort": { threadId: string };
  "btw.clear": { threadId: string };
  "btw.delete": { threadId: string };
  "btw.handoff": { threadId: string; mode: BtwHandoffMode };
  "session.metrics.get": { sessionId: string };
}

export type CoreMethod = keyof CoreRequestMap & string;

export interface CoreResultMap {
  "cli.status": CliStatus;
  "session.setCliModel": { session: Session };
  "project.list": { projects: Project[] };
  "project.create": Project;
  "project.delete": { ok: true };
  "session.create": Session;
  "session.list": { sessions: Session[] };
  "session.open": { messages: Message[]; usage: SessionUsage };
  "session.delete": { ok: true };
  "message.send": { ok: true };
  "turn.abort": { ok: true };
  "permission.respond": { ok: true };
  "config.get": {
    provider: string;
    model: string;
    version: string;
    secretKey: string;
    requiresApiKey: boolean;
    permissionMode: PermissionMode;
    agentBackend: AgentBackend;
    opencodeModel: string;
  };
  "config.setModel": { ok: true; model: string };
  "config.setProvider": {
    ok: true;
    provider: string;
    model: string;
    secretKey: string;
    requiresApiKey: boolean;
  };
  "config.setPermissionMode": { ok: true; mode: PermissionMode };
  "config.setBackend": { ok: true; backend: AgentBackend };
  "config.setOpenCodeModel": { ok: true; model: string };
  "models.list": { models: ModelInfo[] };
  "opencode.status": { status: OpenCodeStatus };
  "opencode.refresh": { status: OpenCodeStatus };
  "opencode.restart": { status: OpenCodeStatus };
  "opencode.account.activate": { ok: true };
  "opencode.account.remove": { ok: true };
  "opencode.models": { models: ModelInfo[] };
  "opencode.login.start": { attempt: OpenCodeLoginAttempt };
  "opencode.login.status": { state: OpenCodeLoginState };
  "opencode.login.complete": { ok: true };
  "opencode.login.cancel": { ok: true };
  "usage.get": { sessions: UsageBreakdown[] };
  "session.search": { hits: SessionSearchHit[] };
  "session.branch": { session: Session };
  "session.export": { path: string };
  "session.setOpenCodeModel": { ok: true; model: string };
  "session.setBackend": { session: Session };
  "files.list": { entries: FileEntry[] };
  "files.read": FileContent;
  "git.status": { status: GitStatus };
  "git.diff": GitDiff;
  "mcp.servers.list": { servers: McpServerStatus[] };
  "mcp.tools.list": { tools: McpToolInfo[] };
  "mcp.server.add": { ok: true };
  "mcp.server.remove": { ok: true };
  "mcp.server.restart": { ok: true };
  "mcp.server.authorize": { ok: true };
  "mcp.elicitation.respond": { ok: true };
  "session.mcp.get": { servers: SessionMcpServer[] };
  "session.mcp.set": { servers: SessionMcpServer[] };
  "skills.list": { skills: SkillInfo[]; activeSkillIds: string[] };
  "session.skills.set": { activeSkillIds: string[] };
  "session.taskState.get": { taskState: TaskState | null };
  "session.taskState.set": { taskState: TaskState };
  "session.artifacts.list": { artifacts: ArtifactRef[] };
  "session.artifact.read": ArtifactSlice;
  "btw.list": { threads: BtwThread[] };
  "btw.create": BtwThread;
  "btw.open": { thread: BtwThread; messages: BtwMessage[]; turnActive: boolean };
  "btw.send": { ok: true };
  "btw.abort": { ok: true };
  "btw.clear": { ok: true };
  "btw.delete": { ok: true };
  "btw.handoff": { message: Message };
  "session.metrics.get": { metrics: SessionMetrics };
}

// ---------------------------------------------------------------------------
// Events (core → UI), relayed by the shell
// ---------------------------------------------------------------------------

export interface CoreEventMap {
  "core.ready": { version: string };
  "core.died": { exitCode: number | null };
  "project.created": { project: Project };
  "project.deleted": { projectId: string };
  "session.created": { session: Session };
  "session.updated": { session: Session };
  "session.history": { sessionId: string; messages: Message[] };
  "message.completed": { sessionId: string; message: Message };
  "message.delta": { sessionId: string; messageId: string; delta: string };
  "message.reasoning.delta": { sessionId: string; messageId: string; delta: string };
  "turn.status": { sessionId: string; status: TurnStatusInfo };
  "toolcall.updated": { call: ToolCallInfo };
  "permission.requested": { request: PermissionRequest };
  "permission.resolved": { requestId: string; decision: PermissionEffect };
  "turn.started": { sessionId: string };
  "turn.completed": { sessionId: string };
  "turn.aborted": { sessionId: string };
  "usage.updated": { sessionId: string; usage: SessionUsage };
  "secrets.missing": { key: string };
  "mcp.status": { status: McpServerStatus };
  "session.mcp.updated": { sessionId: string; servers: SessionMcpServer[] };
  "session.skills.updated": { sessionId: string; activeSkillIds: string[] };
  "session.taskState.updated": { sessionId: string; taskState: TaskState };
  "btw.created": { thread: BtwThread };
  "btw.updated": { thread: BtwThread };
  "btw.deleted": { sessionId: string; threadId: string };
  "btw.cleared": { sessionId: string; threadId: string };
  "btw.turn.started": { sessionId: string; threadId: string };
  "btw.turn.completed": { sessionId: string; threadId: string };
  "btw.turn.aborted": { sessionId: string; threadId: string };
  "btw.message.delta": { sessionId: string; threadId: string; messageId: string; delta: string };
  "btw.message.completed": { sessionId: string; threadId: string; message: BtwMessage };
  "btw.toolcall.updated": { sessionId: string; threadId: string; call: ToolCallInfo };
  "opencode.status": { status: OpenCodeStatus };
  "mcp.elicitation.requested": { request: McpElicitationRequest };
  "mcp.elicitation.resolved": { requestId: string };
  "context.inspected": { report: ContextReport };
  log: { level: "info" | "warn" | "error"; message: string };
}

export type CoreEventName = keyof CoreEventMap & string;

// ---------------------------------------------------------------------------
// Wire format (JSON Lines over stdio)
// ---------------------------------------------------------------------------

export interface CoreRequest {
  kind: "request";
  id: string;
  /** CoreMethod, or a shell-handled method such as "secrets.get". */
  method: CoreMethod | string;
  params?: Record<string, unknown>;
}

export interface CoreError {
  code: string;
  message: string;
}

export interface CoreResponse {
  kind: "response";
  id: string;
  result?: unknown;
  error?: CoreError;
}

export interface CoreEvent {
  kind: "event";
  event: CoreEventName | string;
  params: Record<string, unknown>;
}

export type WireMessage = CoreRequest | CoreResponse | CoreEvent;
