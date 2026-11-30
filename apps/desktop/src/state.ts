import type {
  AgentBackend,
  BtwMessage,
  BtwThread,
  CoreEventMap,
  McpElicitationRequest,
  McpServerStatus,
  McpToolInfo,
  Message,
  ModelInfo,
  OpenCodeStatus,
  PermissionMode,
  PermissionRequest,
  Project,
  Session,
  SessionMcpServer,
  SessionUsage,
  SkillInfo,
  ToolCallBlock,
  ToolCallInfo,
  ToolResultBlock,
  TurnStatusInfo,
} from "@jd/contracts";

export interface StreamingState {
  sessionId: string;
  messageId: string;
  text: string;
  reasoning: string;
}

export interface BtwStreamingState {
  threadId: string;
  messageId: string;
  text: string;
}

export interface AppState {
  projects: Project[];
  activeProjectId: string | null;
  sessions: Session[];
  activeId: string | null;
  messages: Message[];
  calls: ToolCallInfo[];
  streaming: StreamingState | null;
  turnStatus: TurnStatusInfo | null;
  permission: PermissionRequest | null;
  permissionQueue: PermissionRequest[];
  needsApiKey: boolean;
  provider: string;
  model: string;
  models: ModelInfo[];
  secretKey: string;
  requiresApiKey: boolean;
  permissionMode: PermissionMode;
  agentBackend: AgentBackend;
  opencodeModel: string;
  opencodeStatus: OpenCodeStatus | null;
  opencodeModels: ModelInfo[];
  turnActive: boolean;
  coreDied: boolean;
  mcpServers: McpServerStatus[];
  mcpTools: McpToolInfo[];
  sessionMcpServers: SessionMcpServer[];
  availableSkills: SkillInfo[];
  activeSkillIds: string[];
  btwThreads: BtwThread[];
  activeBtwThreadId: string | null;
  btwMessages: BtwMessage[];
  btwCalls: ToolCallInfo[];
  btwStreaming: BtwStreamingState | null;
  btwTurnActive: boolean;
  elicitation: McpElicitationRequest | null;
  usage: { inputTokens: number; outputTokens: number } | null;
}

export const initialState: AppState = {
  projects: [],
  activeProjectId: null,
  sessions: [],
  activeId: null,
  messages: [],
  calls: [],
  streaming: null,
  turnStatus: null,
  permission: null,
  permissionQueue: [],
  needsApiKey: false,
  provider: "",
  model: "",
  models: [],
  secretKey: "",
  requiresApiKey: true,
  permissionMode: "ask",
  agentBackend: "native",
  opencodeModel: "",
  opencodeStatus: null,
  opencodeModels: [],
  turnActive: false,
  coreDied: false,
  mcpServers: [],
  mcpTools: [],
  sessionMcpServers: [],
  availableSkills: [],
  activeSkillIds: [],
  btwThreads: [],
  activeBtwThreadId: null,
  btwMessages: [],
  btwCalls: [],
  btwStreaming: null,
  btwTurnActive: false,
  elicitation: null,
  usage: null,
};

export type Action =
  | { type: "projects.loaded"; projects: Project[]; activeProjectId: string | null }
  | { type: "project.created"; project: Project }
  | { type: "project.deleted"; projectId: string }
  | { type: "project.selected"; projectId: string }
  | { type: "sessions.loaded"; sessions: Session[] }
  | { type: "session.created"; session: Session }
  | { type: "session.updated"; session: Session }
  | { type: "session.deleted"; sessionId: string }
  | { type: "session.activated"; sessionId: string; messages: Message[]; usage: SessionUsage }
  | { type: "message.delta"; sessionId: string; messageId: string; delta: string }
  | { type: "message.reasoning.delta"; sessionId: string; messageId: string; delta: string }
  | { type: "message.completed"; sessionId: string; message: Message }
  | { type: "turn.status"; sessionId: string; status: TurnStatusInfo }
  | { type: "toolcall.updated"; call: ToolCallInfo }
  | { type: "permission.requested"; request: PermissionRequest }
  | { type: "permission.resolved"; requestId: string }
  | { type: "turn.started" }
  | { type: "turn.ended" }
  | { type: "usage.updated"; usage: CoreEventMap["usage.updated"]["usage"] }
  | { type: "secrets.missing"; key: string }
  | { type: "onboarding.dismissed" }
  | {
      type: "config.loaded";
      provider: string;
      model: string;
      secretKey: string;
      requiresApiKey: boolean;
      permissionMode: PermissionMode;
      agentBackend: AgentBackend;
      opencodeModel: string;
    }
  | {
      type: "provider.changed";
      provider: string;
      model: string;
      secretKey: string;
      requiresApiKey: boolean;
    }
  | { type: "models.loaded"; models: ModelInfo[] }
  | { type: "model.set"; model: string }
  | { type: "mcp.servers.loaded"; servers: McpServerStatus[] }
  | { type: "mcp.tools.loaded"; tools: McpToolInfo[] }
  | { type: "mcp.status"; status: McpServerStatus }
  | { type: "session.mcp.updated"; sessionId: string; servers: SessionMcpServer[] }
  | {
      type: "session.skills.loaded";
      sessionId: string;
      skills: SkillInfo[];
      activeSkillIds: string[];
    }
  | { type: "session.skills.updated"; sessionId: string; activeSkillIds: string[] }
  | {
      type: "btw.threads.merged";
      sessionId: string;
      threads: BtwThread[];
    }
  | {
      type: "btw.loaded";
      sessionId: string;
      threads: BtwThread[];
      activeThreadId: string | null;
      messages: BtwMessage[];
      turnActive: boolean;
    }
  | { type: "btw.created"; thread: BtwThread }
  | { type: "btw.updated"; thread: BtwThread }
  | {
      type: "btw.activated";
      sessionId: string;
      threadId: string;
      messages: BtwMessage[];
      turnActive: boolean;
    }
  | { type: "btw.deleted"; sessionId: string; threadId: string }
  | { type: "btw.cleared"; sessionId: string; threadId: string }
  | { type: "btw.turn.started"; sessionId: string; threadId: string }
  | { type: "btw.turn.ended"; sessionId: string; threadId: string }
  | {
      type: "btw.message.delta";
      sessionId: string;
      threadId: string;
      messageId: string;
      delta: string;
    }
  | { type: "btw.message.completed"; sessionId: string; threadId: string; message: BtwMessage }
  | { type: "btw.toolcall.updated"; sessionId: string; threadId: string; call: ToolCallInfo }
  | { type: "mcp.elicitation.requested"; request: McpElicitationRequest }
  | { type: "mcp.elicitation.resolved"; requestId: string }
  | { type: "permission.mode"; mode: PermissionMode }
  | { type: "backend.set"; backend: AgentBackend }
  | { type: "opencode.model.set"; model: string }
  | { type: "opencode.status"; status: OpenCodeStatus }
  | { type: "opencode.models.loaded"; models: ModelInfo[] }
  | { type: "core.died" };

/** Rebuild tool-call cards from a stored transcript (session resume). */
export function rebuildCalls(messages: Message[]): ToolCallInfo[] {
  return rebuildCallsFromBlocks(
    messages.map((m) => ({ sessionId: m.sessionId, content: m.content })),
  );
}

function rebuildCallsFromBlocks(
  messages: Array<{ sessionId: string; content: Message["content"] }>,
): ToolCallInfo[] {
  const results = new Map<string, ToolResultBlock>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result") results.set(block.callId, block);
    }
  }
  const calls: ToolCallInfo[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_call") {
        const toolCall = block as ToolCallBlock;
        const result = results.get(toolCall.callId);
        calls.push({
          callId: toolCall.callId,
          sessionId: message.sessionId,
          name: toolCall.name,
          input: toolCall.input,
          state: result ? (result.isError ? "failed" : "done") : "failed",
          result: result ? result.content : null,
          isError: result ? result.isError : true,
          durationMs: null,
        });
      }
    }
  }
  return calls;
}

const EMPTY_BTW_STATE = {
  btwThreads: [] as BtwThread[],
  activeBtwThreadId: null as string | null,
  btwMessages: [] as BtwMessage[],
  btwCalls: [] as ToolCallInfo[],
  btwStreaming: null as BtwStreamingState | null,
  btwTurnActive: false,
};

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "projects.loaded":
      return { ...state, projects: action.projects, activeProjectId: action.activeProjectId };

    case "project.created":
      return {
        ...state,
        projects: state.projects.some((project) => project.id === action.project.id)
          ? state.projects
          : [action.project, ...state.projects],
        activeProjectId: action.project.id,
        activeId: null,
        messages: [],
        calls: [],
        streaming: null,
        turnActive: false,
        turnStatus: null,
        permission: null,
        permissionQueue: [],
        sessionMcpServers: [],
        availableSkills: [],
        activeSkillIds: [],
        ...EMPTY_BTW_STATE,
        usage: null,
      };

    case "project.selected":
      return {
        ...state,
        activeProjectId: action.projectId,
        activeId: null,
        messages: [],
        calls: [],
        streaming: null,
        turnActive: false,
        turnStatus: null,
        permission: null,
        permissionQueue: [],
        sessionMcpServers: [],
        availableSkills: [],
        activeSkillIds: [],
        ...EMPTY_BTW_STATE,
        usage: null,
      };

    case "project.deleted": {
      const activeSessionDeleted = state.sessions.some(
        (session) => session.id === state.activeId && session.projectId === action.projectId,
      );
      const deletedSessionIds = new Set(
        state.sessions
          .filter((session) => session.projectId === action.projectId)
          .map((session) => session.id),
      );
      const remainingPermissions = state.permissionQueue.filter(
        (req) => !deletedSessionIds.has(req.sessionId),
      );
      return {
        ...state,
        projects: state.projects.filter((project) => project.id !== action.projectId),
        sessions: state.sessions.filter((session) => session.projectId !== action.projectId),
        activeProjectId: state.activeProjectId === action.projectId ? null : state.activeProjectId,
        permissionQueue: remainingPermissions,
        permission: remainingPermissions[0] ?? null,
        ...(activeSessionDeleted
          ? {
              activeId: null,
              messages: [],
              calls: [],
              streaming: null,
              turnActive: false,
              turnStatus: null,
              ...EMPTY_BTW_STATE,
              usage: null,
            }
          : {}),
      };
    }

    case "sessions.loaded":
      return { ...state, sessions: action.sessions };

    case "session.created":
      if (state.sessions.some((session) => session.id === action.session.id)) return state;
      return {
        ...state,
        sessions: [action.session, ...state.sessions],
        activeProjectId: action.session.projectId,
      };

    case "session.updated":
      return {
        ...state,
        sessions: state.sessions.map((s) => (s.id === action.session.id ? action.session : s)),
      };

    case "session.deleted": {
      const isActive = state.activeId === action.sessionId;
      const remainingPermissions = state.permissionQueue.filter(
        (req) => req.sessionId !== action.sessionId,
      );
      return {
        ...state,
        sessions: state.sessions.filter((s) => s.id !== action.sessionId),
        permissionQueue: remainingPermissions,
        permission: remainingPermissions[0] ?? null,
        ...(isActive
          ? {
              activeId: null,
              messages: [],
              calls: [],
              streaming: null,
              turnActive: false,
              turnStatus: null,
              ...EMPTY_BTW_STATE,
              usage: null,
            }
          : {}),
      };
    }

    case "session.activated":
      return {
        ...state,
        activeProjectId:
          state.sessions.find((session) => session.id === action.sessionId)?.projectId ??
          state.activeProjectId,
        activeId: action.sessionId,
        messages: action.messages,
        calls: rebuildCalls(action.messages),
        streaming: null,
        turnActive: false,
        turnStatus: null,
        permission: null,
        permissionQueue: [],
        ...EMPTY_BTW_STATE,
        usage: {
          inputTokens: action.usage.inputTokens,
          outputTokens: action.usage.outputTokens,
        },
      };

    case "message.delta": {
      if (action.sessionId !== state.activeId) return state;
      const current = state.streaming;
      const sameMessage = current !== null && current.messageId === action.messageId;
      const text = sameMessage ? current.text + action.delta : action.delta;
      return {
        ...state,
        streaming: {
          sessionId: action.sessionId,
          messageId: action.messageId,
          text,
          reasoning: sameMessage ? current.reasoning : "",
        },
      };
    }

    case "message.reasoning.delta": {
      if (action.sessionId !== state.activeId) return state;
      const current = state.streaming;
      const sameMessage = current !== null && current.messageId === action.messageId;
      return {
        ...state,
        streaming: {
          sessionId: action.sessionId,
          messageId: action.messageId,
          text: sameMessage ? current.text : "",
          reasoning: sameMessage ? current.reasoning + action.delta : action.delta,
        },
      };
    }

    case "turn.status": {
      if (action.sessionId !== state.activeId) return state;
      return { ...state, turnStatus: action.status };
    }

    case "message.completed": {
      if (action.sessionId !== state.activeId) return state;
      if (state.messages.some((m) => m.id === action.message.id)) return state;
      const streamingDone = state.streaming?.messageId === action.message.id;
      return {
        ...state,
        messages: [...state.messages, action.message],
        streaming: streamingDone ? null : state.streaming,
      };
    }

    case "toolcall.updated": {
      if (action.call.sessionId !== state.activeId) return state;
      const index = state.calls.findIndex((c) => c.callId === action.call.callId);
      const calls = [...state.calls];
      if (index === -1) calls.push(action.call);
      else calls[index] = action.call;
      return { ...state, calls };
    }

    case "permission.requested": {
      const exists = state.permissionQueue.some(
        (req) => req.requestId === action.request.requestId,
      );
      const nextQueue = exists ? state.permissionQueue : [...state.permissionQueue, action.request];
      return { ...state, permissionQueue: nextQueue, permission: nextQueue[0] ?? null };
    }

    case "permission.resolved": {
      const nextQueue = state.permissionQueue.filter((req) => req.requestId !== action.requestId);
      return { ...state, permissionQueue: nextQueue, permission: nextQueue[0] ?? null };
    }

    case "turn.started":
      return { ...state, turnActive: true, streaming: null, turnStatus: null };

    case "turn.ended":
      return { ...state, turnActive: false, streaming: null, turnStatus: null };

    case "usage.updated":
      return {
        ...state,
        usage: { inputTokens: action.usage.inputTokens, outputTokens: action.usage.outputTokens },
      };

    case "secrets.missing":
      return { ...state, needsApiKey: true };

    case "onboarding.dismissed":
      return { ...state, needsApiKey: false };

    case "config.loaded":
      return {
        ...state,
        provider: action.provider,
        model: action.model,
        secretKey: action.secretKey,
        requiresApiKey: action.requiresApiKey,
        permissionMode: action.permissionMode,
        agentBackend: action.agentBackend,
        opencodeModel: action.opencodeModel,
      };

    case "provider.changed":
      return {
        ...state,
        provider: action.provider,
        model: action.model,
        secretKey: action.secretKey,
        requiresApiKey: action.requiresApiKey,
      };

    case "models.loaded":
      return { ...state, models: action.models };

    case "model.set":
      return { ...state, model: action.model };

    case "mcp.servers.loaded":
      return { ...state, mcpServers: action.servers };

    case "mcp.tools.loaded":
      return { ...state, mcpTools: action.tools };

    case "session.mcp.updated":
      return action.sessionId === state.activeId
        ? { ...state, sessionMcpServers: action.servers }
        : state;

    case "session.skills.loaded":
      return action.sessionId === state.activeId
        ? { ...state, availableSkills: action.skills, activeSkillIds: action.activeSkillIds }
        : state;

    case "session.skills.updated":
      return action.sessionId === state.activeId
        ? { ...state, activeSkillIds: action.activeSkillIds }
        : state;

    case "btw.threads.merged": {
      if (action.sessionId !== state.activeId) return state;
      const seen = new Set(state.btwThreads.map((t) => t.id));
      const added = action.threads.filter((t) => !seen.has(t.id));
      return added.length > 0 ? { ...state, btwThreads: [...state.btwThreads, ...added] } : state;
    }

    case "btw.loaded": {
      if (action.sessionId !== state.activeId) return state;
      const seen = new Set(action.threads.map((t) => t.id));
      const merged = [...state.btwThreads.filter((t) => !seen.has(t.id)), ...action.threads];
      return {
        ...state,
        btwThreads: merged,
        activeBtwThreadId: action.activeThreadId,
        btwMessages: action.messages,
        btwCalls: rebuildCallsFromBlocks(
          action.messages.map((m) => ({ sessionId: action.sessionId, content: m.content })),
        ),
        btwStreaming: null,
        btwTurnActive: action.turnActive,
      };
    }

    case "btw.created": {
      if (action.thread.sessionId !== state.activeId) return state;
      if (state.btwThreads.some((t) => t.id === action.thread.id)) return state;
      return {
        ...state,
        btwThreads: [action.thread, ...state.btwThreads],
        activeBtwThreadId: action.thread.id,
        btwMessages: [],
        btwCalls: [],
        btwStreaming: null,
        btwTurnActive: false,
      };
    }

    case "btw.updated":
      if (action.thread.sessionId !== state.activeId) return state;
      return {
        ...state,
        btwThreads: state.btwThreads.map((t) => (t.id === action.thread.id ? action.thread : t)),
      };

    case "btw.activated":
      if (action.sessionId !== state.activeId) return state;
      return {
        ...state,
        activeBtwThreadId: action.threadId,
        btwMessages: action.messages,
        btwCalls: rebuildCallsFromBlocks(
          action.messages.map((m) => ({
            sessionId: action.sessionId,
            content: m.content,
          })),
        ),
        btwStreaming: null,
        btwTurnActive: action.turnActive,
      };

    case "btw.deleted": {
      if (action.sessionId !== state.activeId) return state;
      const remaining = state.btwThreads.filter((t) => t.id !== action.threadId);
      const deletedActive = state.activeBtwThreadId === action.threadId;
      return {
        ...state,
        btwThreads: remaining,
        ...(deletedActive
          ? {
              activeBtwThreadId: remaining[0]?.id ?? null,
              btwMessages: [],
              btwCalls: [],
              btwStreaming: null,
              btwTurnActive: false,
            }
          : {}),
      };
    }

    case "btw.cleared":
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      return {
        ...state,
        btwMessages: [],
        btwCalls: [],
        btwStreaming: null,
        btwTurnActive: false,
      };

    case "btw.turn.started":
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      return { ...state, btwTurnActive: true, btwStreaming: null };

    case "btw.turn.ended":
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      return { ...state, btwTurnActive: false, btwStreaming: null };

    case "btw.message.delta": {
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      const current = state.btwStreaming;
      const same = current !== null && current.messageId === action.messageId;
      return {
        ...state,
        btwStreaming: {
          threadId: action.threadId,
          messageId: action.messageId,
          text: same ? current.text + action.delta : action.delta,
        },
      };
    }

    case "btw.message.completed": {
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      if (state.btwMessages.some((m) => m.id === action.message.id)) return state;
      const streamingDone = state.btwStreaming?.messageId === action.message.id;
      return {
        ...state,
        btwMessages: [...state.btwMessages, action.message],
        btwStreaming: streamingDone ? null : state.btwStreaming,
      };
    }

    case "btw.toolcall.updated": {
      if (action.sessionId !== state.activeId || action.threadId !== state.activeBtwThreadId) {
        return state;
      }
      const index = state.btwCalls.findIndex((c) => c.callId === action.call.callId);
      const btwCalls = [...state.btwCalls];
      if (index === -1) btwCalls.push(action.call);
      else btwCalls[index] = action.call;
      return { ...state, btwCalls };
    }

    case "mcp.status": {
      const index = state.mcpServers.findIndex((s) => s.name === action.status.name);
      const mcpServers = [...state.mcpServers];
      if (index === -1) mcpServers.push(action.status);
      else mcpServers[index] = action.status;
      return { ...state, mcpServers };
    }

    case "mcp.elicitation.requested":
      return { ...state, elicitation: action.request };

    case "mcp.elicitation.resolved":
      return state.elicitation?.requestId === action.requestId
        ? { ...state, elicitation: null }
        : state;

    case "permission.mode":
      return { ...state, permissionMode: action.mode };

    case "backend.set":
      return { ...state, agentBackend: action.backend };

    case "opencode.model.set":
      return { ...state, opencodeModel: action.model };

    case "opencode.status":
      return { ...state, opencodeStatus: action.status };

    case "opencode.models.loaded":
      return { ...state, opencodeModels: action.models };

    case "core.died":
      return { ...state, coreDied: true };
  }
}
