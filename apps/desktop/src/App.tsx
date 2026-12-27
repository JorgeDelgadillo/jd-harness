import { useCliAgents, isCli, backendNames } from "./cliAgents";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  AgentBackend,
  BtwHandoffMode,
  BtwMode,
  CoreEvent,
  CoreEventMap,
  McpElicitationAction,
  McpServerConfig,
  PermissionMode,
  Project,
  Session,
  SessionExportFormat,
  SessionMetrics,
  SessionSearchHit,
  UsageBreakdown,
} from "@jd/contracts";
import { coreCall, onCoreEvent, shell } from "./api";
import { parseBtwCommand } from "./btwCommand";
import { initialState, reducer, type Action } from "./state";
import { SessionSidebar } from "./components/SessionSidebar";
import { Chat } from "./components/Chat";
import { Composer } from "./components/Composer";
import { PermissionModal } from "./components/PermissionModal";
import { OnboardingModal } from "./components/OnboardingModal";
import { McpElicitationModal } from "./components/McpElicitationModal";
import { UsagePanel } from "./components/UsagePanel";
import { SidebarFooter } from "./components/SidebarFooter";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { RightPanel } from "./components/RightPanel";
import { BtwPanel } from "./components/BtwPanel";
import { Icon } from "./components/Icon";
import { ProjectModal } from "./components/ProjectModal";

function handleCoreEvent(
  event: CoreEvent,
  activeId: string | null,
  dispatch: React.Dispatch<Action>,
  onError: (message: string) => void,
): void {
  switch (event.event) {
    case "project.created": {
      const params = event.params as CoreEventMap["project.created"];
      dispatch({ type: "project.created", project: params.project });
      break;
    }
    case "project.deleted": {
      const params = event.params as CoreEventMap["project.deleted"];
      dispatch({ type: "project.deleted", projectId: params.projectId });
      break;
    }
    case "session.created": {
      const params = event.params as CoreEventMap["session.created"];
      dispatch({ type: "session.created", session: params.session });
      break;
    }
    case "session.updated": {
      const params = event.params as CoreEventMap["session.updated"];
      dispatch({ type: "session.updated", session: params.session });
      break;
    }
    case "message.delta": {
      const params = event.params as CoreEventMap["message.delta"];
      dispatch({ type: "message.delta", ...params });
      break;
    }
    case "message.reasoning.delta": {
      const params = event.params as CoreEventMap["message.reasoning.delta"];
      dispatch({ type: "message.reasoning.delta", ...params });
      break;
    }
    case "turn.status": {
      const params = event.params as CoreEventMap["turn.status"];
      dispatch({ type: "turn.status", ...params });
      break;
    }
    case "message.completed": {
      const params = event.params as CoreEventMap["message.completed"];
      dispatch({ type: "message.completed", ...params });
      break;
    }
    case "toolcall.updated": {
      const params = event.params as CoreEventMap["toolcall.updated"];
      dispatch({ type: "toolcall.updated", ...params });
      break;
    }
    case "permission.requested": {
      const params = event.params as CoreEventMap["permission.requested"];
      dispatch({ type: "permission.requested", request: params.request });
      break;
    }
    case "permission.resolved": {
      const params = event.params as CoreEventMap["permission.resolved"];
      dispatch({ type: "permission.resolved", requestId: params.requestId });
      break;
    }
    case "turn.started": {
      const params = event.params as CoreEventMap["turn.started"];
      if (params.sessionId === activeId) dispatch({ type: "turn.started" });
      break;
    }
    case "turn.completed":
    case "turn.aborted": {
      const params = event.params as CoreEventMap["turn.completed"];
      if (params.sessionId === activeId) dispatch({ type: "turn.ended" });
      break;
    }
    case "usage.updated": {
      const params = event.params as CoreEventMap["usage.updated"];
      if (params.sessionId === activeId) dispatch({ type: "usage.updated", usage: params.usage });
      break;
    }
    case "secrets.missing": {
      const params = event.params as CoreEventMap["secrets.missing"];
      dispatch({ type: "secrets.missing", key: params.key });
      break;
    }
    case "mcp.status": {
      const params = event.params as CoreEventMap["mcp.status"];
      dispatch({ type: "mcp.status", status: params.status });
      break;
    }
    case "session.mcp.updated": {
      const params = event.params as CoreEventMap["session.mcp.updated"];
      dispatch({
        type: "session.mcp.updated",
        sessionId: params.sessionId,
        servers: params.servers,
      });
      break;
    }
    case "session.skills.updated": {
      const params = event.params as CoreEventMap["session.skills.updated"];
      dispatch({
        type: "session.skills.updated",
        sessionId: params.sessionId,
        activeSkillIds: params.activeSkillIds,
      });
      break;
    }
    case "btw.created": {
      const params = event.params as CoreEventMap["btw.created"];
      dispatch({ type: "btw.created", thread: params.thread });
      break;
    }
    case "btw.updated": {
      const params = event.params as CoreEventMap["btw.updated"];
      dispatch({ type: "btw.updated", thread: params.thread });
      break;
    }
    case "btw.deleted": {
      const params = event.params as CoreEventMap["btw.deleted"];
      dispatch({ type: "btw.deleted", sessionId: params.sessionId, threadId: params.threadId });
      break;
    }
    case "btw.cleared": {
      const params = event.params as CoreEventMap["btw.cleared"];
      dispatch({ type: "btw.cleared", sessionId: params.sessionId, threadId: params.threadId });
      break;
    }
    case "btw.turn.started": {
      const params = event.params as CoreEventMap["btw.turn.started"];
      dispatch({
        type: "btw.turn.started",
        sessionId: params.sessionId,
        threadId: params.threadId,
      });
      break;
    }
    case "btw.turn.completed":
    case "btw.turn.aborted": {
      const params = event.params as CoreEventMap["btw.turn.completed"];
      dispatch({
        type: "btw.turn.ended",
        sessionId: params.sessionId,
        threadId: params.threadId,
      });
      break;
    }
    case "btw.message.delta": {
      const params = event.params as CoreEventMap["btw.message.delta"];
      dispatch({ type: "btw.message.delta", ...params });
      break;
    }
    case "btw.message.completed": {
      const params = event.params as CoreEventMap["btw.message.completed"];
      dispatch({ type: "btw.message.completed", ...params });
      break;
    }
    case "btw.toolcall.updated": {
      const params = event.params as CoreEventMap["btw.toolcall.updated"];
      dispatch({ type: "btw.toolcall.updated", ...params });
      break;
    }
    case "opencode.status": {
      const params = event.params as CoreEventMap["opencode.status"];
      dispatch({ type: "opencode.status", status: params.status });
      break;
    }
    case "mcp.elicitation.requested": {
      const params = event.params as CoreEventMap["mcp.elicitation.requested"];
      dispatch({ type: "mcp.elicitation.requested", request: params.request });
      break;
    }
    case "mcp.elicitation.resolved": {
      const params = event.params as CoreEventMap["mcp.elicitation.resolved"];
      dispatch({ type: "mcp.elicitation.resolved", requestId: params.requestId });
      break;
    }
    case "core.died":
      dispatch({ type: "core.died" });
      break;
    case "log": {
      const params = event.params as CoreEventMap["log"];
      if (params.level === "error") {
        console.error("[core]", params.message);
        onError(params.message);
      }
      break;
    }
  }
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [showSettings, setShowSettings] = useState(false);
  const [showProjectModal, setShowProjectModal] = useState(false);
  const [sidebarVisible, setSidebarVisible] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 760,
  );
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("connections");
  const [showPanel, setShowPanel] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 1100,
  );
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    loadWidth("jd.sidebarWidth", 264, 220, 380),
  );
  const [filePanelWidth, setFilePanelWidth] = useState(() =>
    loadWidth("jd.filePanelWidth", 340, 300, 720),
  );
  const [showUsage, setShowUsage] = useState(false);
  const [usageBreakdown, setUsageBreakdown] = useState<UsageBreakdown[]>([]);
  const [activeMetrics, setActiveMetrics] = useState<SessionMetrics | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fileRequest, setFileRequest] = useState<{ path: string; id: number } | null>(null);
  const fileRequestId = useRef(0);
  const [btwRequest, setBtwRequest] = useState<{ id: number } | null>(null);
  const btwRequestId = useRef(0);
  const activationSeqRef = useRef(0);
  const btwSelectionSeqRef = useRef(0);
  const btwTurnEventSeqRef = useRef<Map<string, number>>(new Map());
  const btwTurnStateRef = useRef<Map<string, boolean>>(new Map());
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = state.activeId;
  const activeBtwThreadIdRef = useRef<string | null>(null);
  activeBtwThreadIdRef.current = state.activeBtwThreadId;
  const btwThreadsRef = useRef(state.btwThreads);
  btwThreadsRef.current = state.btwThreads;
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = state.activeProjectId;
  const activeSession = state.sessions.find((session) => session.id === state.activeId) ?? null;
  const activeProject =
    state.projects.find((project) => project.id === state.activeProjectId) ?? null;
  const activeBackend = activeSession?.backend ?? state.agentBackend;

  const { statuses: cliStatuses, refresh: refreshCli } = useCliAgents(activeBackend);
  const cliStatus = isCli(activeBackend) ? cliStatuses[activeBackend] : undefined;
  const showError = useCallback((message: string) => {
    setErrorMessage(message);
    window.setTimeout(() => setErrorMessage(null), 10_000);
  }, []);

  const openFileInPanel = useCallback((path: string) => {
    fileRequestId.current += 1;
    setShowPanel(true);
    setFileRequest({ path, id: fileRequestId.current });
  }, []);

  const openBtwPanel = useCallback(() => {
    btwRequestId.current += 1;
    setShowPanel(true);
    setBtwRequest({ id: btwRequestId.current });
  }, []);

  useEffect(() => {
    setFileRequest(null);
  }, [state.activeId]);

  useEffect(() => {
    localStorage.setItem("jd.sidebarWidth", String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    localStorage.setItem("jd.filePanelWidth", String(filePanelWidth));
  }, [filePanelWidth]);

  const mcpCatalogKey = state.mcpServers
    .map((server) => `${server.name}:${server.state}:${server.toolCount}`)
    .join("|");

  useEffect(() => {
    if (state.mcpServers.length === 0) {
      dispatch({ type: "mcp.tools.loaded", tools: [] });
      return;
    }
    let cancelled = false;
    void coreCall("mcp.tools.list", {})
      .then(({ tools }) => {
        if (!cancelled) dispatch({ type: "mcp.tools.loaded", tools });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mcpCatalogKey, state.mcpServers.length]);

  const openSettings = useCallback((tab: SettingsTab) => {
    setSettingsTab(tab);
    setShowSettings(true);
  }, []);

  const activate = useCallback(async (session: Session) => {
    const seq = ++activationSeqRef.current;
    const btwSeq = ++btwSelectionSeqRef.current;
    const [result, sessionMcp, sessionSkills, btwList] = await Promise.all([
      coreCall("session.open", { sessionId: session.id }),
      coreCall("session.mcp.get", { sessionId: session.id }).catch(() => ({ servers: [] })),
      coreCall("skills.list", { sessionId: session.id }).catch(() => ({
        skills: [],
        activeSkillIds: [],
      })),
      session.backend === "native"
        ? coreCall("btw.list", { sessionId: session.id }).catch(() => ({ threads: [] }))
        : Promise.resolve({ threads: [] }),
    ]);
    if (activationSeqRef.current !== seq) return;
    dispatch({
      type: "session.activated",
      sessionId: session.id,
      messages: result.messages,
      usage: result.usage,
    });
    dispatch({
      type: "session.mcp.updated",
      sessionId: session.id,
      servers: sessionMcp.servers,
    });
    dispatch({
      type: "session.skills.loaded",
      sessionId: session.id,
      skills: sessionSkills.skills,
      activeSkillIds: sessionSkills.activeSkillIds,
    });
    if (session.backend === "native") {
      dispatch({
        type: "btw.threads.merged",
        sessionId: session.id,
        threads: btwList.threads,
      });
      const latestThread = btwList.threads[0] ?? null;
      const turnSeqBefore = latestThread
        ? (btwTurnEventSeqRef.current.get(latestThread.id) ?? 0)
        : 0;
      let latestBtw = latestThread
        ? await coreCall("btw.open", { threadId: latestThread.id }).catch(() => null)
        : null;
      if (activationSeqRef.current !== seq || btwSelectionSeqRef.current !== btwSeq) return;
      if (latestBtw && (btwTurnEventSeqRef.current.get(latestBtw.thread.id) ?? 0) > turnSeqBefore) {
        latestBtw = await coreCall("btw.open", { threadId: latestBtw.thread.id }).catch(
          () => latestBtw,
        );
        if (activationSeqRef.current !== seq || btwSelectionSeqRef.current !== btwSeq) return;
      }
      const resolvedTurnActive = latestBtw
        ? (btwTurnEventSeqRef.current.get(latestBtw.thread.id) ?? 0) > turnSeqBefore
          ? (btwTurnStateRef.current.get(latestBtw.thread.id) ?? latestBtw.turnActive)
          : latestBtw.turnActive
        : false;
      dispatch({
        type: "btw.loaded",
        sessionId: session.id,
        threads: btwList.threads,
        activeThreadId: latestBtw ? latestBtw.thread.id : null,
        messages: latestBtw ? latestBtw.messages : [],
        turnActive: resolvedTurnActive,
      });
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      unlisten = await onCoreEvent((event) => {
        if (event.event === "core.died") {
          dispatch({ type: "core.died" });
          return;
        }
        if (event.event === "btw.turn.started") {
          const params = event.params as CoreEventMap["btw.turn.started"];
          btwTurnEventSeqRef.current.set(
            params.threadId,
            (btwTurnEventSeqRef.current.get(params.threadId) ?? 0) + 1,
          );
          btwTurnStateRef.current.set(params.threadId, true);
        } else if (event.event === "btw.turn.completed" || event.event === "btw.turn.aborted") {
          const params = event.params as CoreEventMap["btw.turn.completed"];
          btwTurnEventSeqRef.current.set(
            params.threadId,
            (btwTurnEventSeqRef.current.get(params.threadId) ?? 0) + 1,
          );
          btwTurnStateRef.current.set(params.threadId, false);
        } else if (event.event === "btw.message.completed") {
          const params = event.params as CoreEventMap["btw.message.completed"];
          btwTurnEventSeqRef.current.set(
            params.threadId,
            (btwTurnEventSeqRef.current.get(params.threadId) ?? 0) + 1,
          );
        } else if (event.event === "btw.created") {
          btwSelectionSeqRef.current += 1;
        }
        handleCoreEvent(event, activeIdRef.current, dispatch, showError);
      });
      if (disposed) {
        unlisten();
        return;
      }

      const { sessions } = await coreCall("session.list", {});
      if (disposed) return;
      dispatch({ type: "sessions.loaded", sessions });

      const { projects } = await coreCall("project.list", {});
      if (disposed) return;
      const initialSession = sessions[0];
      dispatch({
        type: "projects.loaded",
        projects,
        activeProjectId: initialSession?.projectId ?? projects[0]?.id ?? null,
      });

      const config = await coreCall("config.get", {});
      if (disposed) return;
      dispatch({
        type: "config.loaded",
        provider: config.provider,
        model: config.model,
        secretKey: config.secretKey,
        requiresApiKey: config.requiresApiKey,
        permissionMode: config.permissionMode,
        agentBackend: config.agentBackend,
        opencodeModel: config.opencodeModel,
      });

      if (config.agentBackend !== "native") {
        dispatch({ type: "onboarding.dismissed" });
      } else if (config.requiresApiKey) {
        const exists = await shell.secretExists(config.secretKey).catch((err: unknown) => {
          console.error("[shell] keychain unavailable:", err);
          return false;
        });
        if (disposed) return;
        if (!exists) dispatch({ type: "secrets.missing", key: config.secretKey });
      }

      const modelList = await coreCall("models.list", {}).catch((err: unknown) => {
        console.error("[core] model list failed:", err);
        return { models: [] };
      });
      if (disposed) return;
      dispatch({ type: "models.loaded", models: modelList.models });

      const mcpList = await coreCall("mcp.servers.list", {}).catch((err: unknown) => {
        console.error("[core] mcp list failed:", err);
        return { servers: [] };
      });
      if (disposed) return;
      dispatch({ type: "mcp.servers.loaded", servers: mcpList.servers });

      const mcpToolList = await coreCall("mcp.tools.list", {}).catch(() => ({ tools: [] }));
      if (disposed) return;
      dispatch({ type: "mcp.tools.loaded", tools: mcpToolList.tools });

      const openCodeStatus = await coreCall("opencode.status", {}).catch((err: unknown) => {
        console.error("[core] OpenCode status failed:", err);
        return null;
      });
      if (!disposed && openCodeStatus) {
        dispatch({ type: "opencode.status", status: openCodeStatus.status });
      }

      if (config.agentBackend === "opencode") {
        const openCodeModels = await coreCall("opencode.models", {}).catch((err: unknown) => {
          console.error("[core] OpenCode models failed:", err);
          return { models: [] };
        });
        if (!disposed) {
          dispatch({ type: "opencode.models.loaded", models: openCodeModels.models });
          if (!config.opencodeModel && openCodeModels.models.length > 0) {
            const preferred =
              openCodeModels.models.find((model) => model.id.startsWith("opencode-go/")) ??
              openCodeModels.models[0];
            if (preferred) {
              await coreCall("config.setOpenCodeModel", { model: preferred.id }).catch(
                () => undefined,
              );
              if (!disposed) dispatch({ type: "opencode.model.set", model: preferred.id });
            }
          }
        }
      }

      if (initialSession) void activate(initialSession);
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [activate, showError]);

  const createSession = useCallback(async () => {
    const projectId = activeProjectIdRef.current;
    if (!projectId) {
      setShowProjectModal(true);
      return;
    }
    const session = await coreCall("session.create", { projectId });
    dispatch({ type: "session.created", session });
    await activate(session);
  }, [activate]);

  const selectProject = useCallback(
    async (projectId: string) => {
      activationSeqRef.current += 1;
      dispatch({ type: "project.selected", projectId });
      const first = state.sessions.find((session) => session.projectId === projectId);
      if (first) await activate(first);
    },
    [activate, state.sessions],
  );

  const createProject = useCallback(async (input: { name?: string; workdir: string }) => {
    const project = await coreCall("project.create", input);
    activationSeqRef.current += 1;
    dispatch({ type: "project.created", project });
  }, []);

  const deleteProject = useCallback(async (project: Project) => {
    if (!window.confirm(`Delete ${project.name} and all of its chats?`)) return;
    activationSeqRef.current += 1;
    await coreCall("project.delete", { projectId: project.id });
    dispatch({ type: "project.deleted", projectId: project.id });
  }, []);

  const deleteSession = useCallback(async (session: Session) => {
    await coreCall("session.delete", { sessionId: session.id });
    dispatch({ type: "session.deleted", sessionId: session.id });
  }, []);

  const createBtw = useCallback(
    async (mode: BtwMode) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      btwSelectionSeqRef.current += 1;
      try {
        const thread = await coreCall("btw.create", { sessionId, mode });
        dispatch({ type: "btw.created", thread });
        openBtwPanel();
      } catch (err) {
        console.error("[core] failed to create BTW thread:", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [openBtwPanel, showError],
  );

  const selectBtw = useCallback(
    async (threadId: string) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      const seq = ++btwSelectionSeqRef.current;
      const turnSeqBefore = btwTurnEventSeqRef.current.get(threadId) ?? 0;
      try {
        let opened = await coreCall("btw.open", { threadId });
        if (activeIdRef.current !== sessionId || btwSelectionSeqRef.current !== seq) return;
        if (opened.thread.sessionId !== sessionId) return;
        if ((btwTurnEventSeqRef.current.get(opened.thread.id) ?? 0) > turnSeqBefore) {
          opened = await coreCall("btw.open", { threadId: opened.thread.id });
          if (activeIdRef.current !== sessionId || btwSelectionSeqRef.current !== seq) return;
          if (opened.thread.sessionId !== sessionId) return;
        }
        const turnActive =
          (btwTurnEventSeqRef.current.get(opened.thread.id) ?? 0) > turnSeqBefore
            ? (btwTurnStateRef.current.get(opened.thread.id) ?? opened.turnActive)
            : opened.turnActive;
        dispatch({
          type: "btw.activated",
          sessionId,
          threadId: opened.thread.id,
          messages: opened.messages,
          turnActive,
        });
      } catch (err) {
        console.error("[core] failed to open BTW thread:", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [showError],
  );

  const handoffBtw = useCallback(
    async (mode: BtwHandoffMode) => {
      const threadId = activeBtwThreadIdRef.current;
      if (!threadId) {
        showError("No active BTW thread to hand off.");
        return;
      }
      try {
        await coreCall("btw.handoff", { threadId, mode });
        setStatusMessage(
          mode === "summarize"
            ? "BTW summary added to the main session."
            : "Full BTW discussion injected into the main session.",
        );
        window.setTimeout(() => setStatusMessage(null), 5000);
      } catch (err) {
        console.error("[core] failed to hand off BTW thread:", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [showError],
  );

  const runBtwCommand = useCallback(
    async (raw: string): Promise<boolean> => {
      const parsed = parseBtwCommand(raw);
      if (!parsed) return false;
      const sessionId = activeIdRef.current;
      if (!sessionId) return true;
      if (parsed.kind === "handoff") {
        await handoffBtw(parsed.mode);
        return true;
      }
      openBtwPanel();
      const existing = btwThreadsRef.current.find((t) => t.id === activeBtwThreadIdRef.current);
      let threadId = existing && existing.mode === parsed.mode ? existing.id : null;
      if (!threadId) {
        btwSelectionSeqRef.current += 1;
        try {
          const created = await coreCall("btw.create", { sessionId, mode: parsed.mode });
          dispatch({ type: "btw.created", thread: created });
          threadId = created.id;
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
          return true;
        }
      }
      if (parsed.prompt.length > 0) {
        if (btwTurnStateRef.current.get(threadId) === true) {
          showError("A BTW turn is already running in this thread. Abort it first.");
          return true;
        }
        try {
          await coreCall("btw.send", { threadId, content: parsed.prompt });
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
        }
      }
      return true;
    },
    [handoffBtw, openBtwPanel, showError],
  );

  const sendBtw = useCallback(
    async (content: string): Promise<boolean> => {
      if (await runBtwCommand(content)) return true;
      const sessionId = activeIdRef.current;
      if (!sessionId) return false;
      let threadId = activeBtwThreadIdRef.current;
      if (!threadId) {
        btwSelectionSeqRef.current += 1;
        try {
          const created = await coreCall("btw.create", { sessionId, mode: "aside" });
          dispatch({ type: "btw.created", thread: created });
          threadId = created.id;
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
          return false;
        }
      }
      if (btwTurnStateRef.current.get(threadId) === true) {
        showError("A BTW turn is already running in this thread. Abort it first.");
        return false;
      }
      try {
        await coreCall("btw.send", { threadId, content });
        return true;
      } catch (err) {
        console.error("[core] BTW send failed:", err);
        showError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [runBtwCommand, showError],
  );

  const abortBtw = useCallback(async () => {
    const threadId = activeBtwThreadIdRef.current;
    if (!threadId) return;
    await coreCall("btw.abort", { threadId });
  }, []);

  const clearBtw = useCallback(async () => {
    const threadId = activeBtwThreadIdRef.current;
    if (!threadId) return;
    try {
      await coreCall("btw.clear", { threadId });
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }, [showError]);

  const dismissBtw = useCallback(async () => {
    const sessionId = activeIdRef.current;
    const threadId = activeBtwThreadIdRef.current;
    if (!sessionId || !threadId) return;
    const seq = ++btwSelectionSeqRef.current;
    const nextThread = btwThreadsRef.current.find((t) => t.id !== threadId) ?? null;
    try {
      await coreCall("btw.delete", { threadId });
      if (nextThread) {
        const turnSeqBefore = btwTurnEventSeqRef.current.get(nextThread.id) ?? 0;
        let opened = await coreCall("btw.open", { threadId: nextThread.id });
        if (activeIdRef.current !== sessionId || btwSelectionSeqRef.current !== seq) return;
        if (opened.thread.sessionId !== sessionId) return;
        if ((btwTurnEventSeqRef.current.get(opened.thread.id) ?? 0) > turnSeqBefore) {
          opened = await coreCall("btw.open", { threadId: opened.thread.id });
          if (activeIdRef.current !== sessionId || btwSelectionSeqRef.current !== seq) return;
          if (opened.thread.sessionId !== sessionId) return;
        }
        const turnActive =
          (btwTurnEventSeqRef.current.get(opened.thread.id) ?? 0) > turnSeqBefore
            ? (btwTurnStateRef.current.get(opened.thread.id) ?? opened.turnActive)
            : opened.turnActive;
        dispatch({
          type: "btw.activated",
          sessionId,
          threadId: opened.thread.id,
          messages: opened.messages,
          turnActive,
        });
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  }, [showError]);

  const send = useCallback(
    async (content: string) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      if (activeBackend === "native" && parseBtwCommand(content)) {
        await runBtwCommand(content);
        return;
      }
      dispatch({ type: "turn.started" });
      try {
        await coreCall("message.send", { sessionId, content });
      } catch (err) {
        dispatch({ type: "turn.ended" });
        console.error("send failed", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeBackend, runBtwCommand, showError],
  );

  const abort = useCallback(async () => {
    const sessionId = activeIdRef.current;
    if (!sessionId) return;
    await coreCall("turn.abort", { sessionId });
  }, []);

  const selectModel = useCallback(async (model: string) => {
    try {
      await coreCall("config.setModel", { model });
      dispatch({ type: "model.set", model });
    } catch (err) {
      console.error("[core] failed to set model:", err);
    }
  }, []);

  const selectProvider = useCallback(async (provider: string) => {
    try {
      const result = await coreCall("config.setProvider", { provider });
      dispatch({
        type: "provider.changed",
        provider: result.provider,
        model: result.model,
        secretKey: result.secretKey,
        requiresApiKey: result.requiresApiKey,
      });
      dispatch({ type: "models.loaded", models: [] });

      if (result.requiresApiKey) {
        const exists = await shell.secretExists(result.secretKey).catch(() => false);
        if (!exists) dispatch({ type: "secrets.missing", key: result.secretKey });
        else dispatch({ type: "onboarding.dismissed" });
      } else {
        dispatch({ type: "onboarding.dismissed" });
      }

      const list = await coreCall("models.list", {}).catch(() => ({ models: [] }));
      dispatch({ type: "models.loaded", models: list.models });
    } catch (err) {
      console.error("[core] failed to set provider:", err);
    }
  }, []);

  const setPermissionMode = useCallback(async (mode: PermissionMode) => {
    try {
      const result = await coreCall("config.setPermissionMode", { mode });
      dispatch({ type: "permission.mode", mode: result.mode });
    } catch (err) {
      console.error("[core] failed to set permission mode:", err);
    }
  }, []);

  const refreshOpenCode = useCallback(async () => {
    const directory = activeSession?.workdir;
    try {
      const { status } = await coreCall("opencode.refresh", directory ? { directory } : {});
      dispatch({ type: "opencode.status", status });
      const { models } = await coreCall("opencode.models", directory ? { directory } : {}).catch(
        () => ({ models: [] }),
      );
      dispatch({ type: "opencode.models.loaded", models });
      if (!state.opencodeModel && models.length > 0) {
        const preferred = models.find((model) => model.id.startsWith("opencode-go/")) ?? models[0];
        if (preferred) {
          await coreCall("config.setOpenCodeModel", { model: preferred.id });
          dispatch({ type: "opencode.model.set", model: preferred.id });
        }
      }
    } catch (err) {
      console.error("[core] failed to refresh OpenCode:", err);
    }
  }, [activeSession?.workdir, state.opencodeModel]);

  const selectBackend = useCallback(
    async (backend: AgentBackend) => {
      try {
        const result = await coreCall("config.setBackend", { backend });
        dispatch({ type: "backend.set", backend: result.backend });

        const active = state.activeId
          ? (state.sessions.find((session) => session.id === state.activeId) ?? null)
          : null;
        if (active && active.backend !== backend) {
          if (state.messages.length === 0) {
            const { session } = await coreCall("session.setBackend", {
              sessionId: active.id,
              backend,
            });
            dispatch({ type: "session.updated", session });
            setStatusMessage(`This session now uses ${backendNames[backend]}.`);
          } else {
            const session = await coreCall("session.create", { projectId: active.projectId });
            dispatch({ type: "session.created", session });
            await activate(session);
            setStatusMessage(
              `Started a new ${backendNames[backend]} session. Your previous chat is in the sidebar.`,
            );
          }
          window.setTimeout(() => setStatusMessage(null), 6000);
        }

        if (backend !== "native") dispatch({ type: "onboarding.dismissed" });
        if (backend === "opencode") {
          await refreshOpenCode();
        }
      } catch (err) {
        console.error("[core] failed to set agent backend:", err);
        showError(String(err));
      }
    },
    [
      activate,
      activeBackend,
      refreshOpenCode,
      showError,
      state.activeId,
      state.messages.length,
      state.sessions,
    ],
  );

  const useProvider = useCallback(
    async (provider: string) => {
      await selectProvider(provider);
      await selectBackend("native");
    },
    [selectBackend, selectProvider],
  );

  const selectOpenCodeModel = useCallback(async (model: string) => {
    const sessionId = activeIdRef.current;
    try {
      if (sessionId) {
        const result = await coreCall("session.setOpenCodeModel", { sessionId, model });
        dispatch({ type: "opencode.model.set", model: result.model });
      } else {
        const result = await coreCall("config.setOpenCodeModel", { model });
        dispatch({ type: "opencode.model.set", model: result.model });
      }
    } catch (err) {
      console.error("[core] failed to set OpenCode model:", err);
    }
  }, []);

  const handleKeySaved = useCallback(
    async (provider: string) => {
      if (provider !== state.provider) return;
      dispatch({ type: "onboarding.dismissed" });
      const list = await coreCall("models.list", {}).catch(() => ({ models: [] }));
      dispatch({ type: "models.loaded", models: list.models });
    },
    [state.provider],
  );

  const handleKeyRemoved = useCallback(
    (provider: string) => {
      if (provider === state.provider) {
        console.warn("[settings] the active provider no longer has a key");
      }
    },
    [state.provider],
  );

  const openUsage = useCallback(async () => {
    const sessionId = activeIdRef.current;
    try {
      const [result, metricsRes] = await Promise.all([
        coreCall("usage.get", sessionId ? { sessionId } : {}),
        sessionId
          ? coreCall("session.metrics.get", { sessionId }).catch(() => null)
          : Promise.resolve(null),
      ]);
      setUsageBreakdown(result.sessions);
      setActiveMetrics(metricsRes ? metricsRes.metrics : null);
      setShowUsage(true);
    } catch (err) {
      console.error("[core] failed to load usage:", err);
    }
  }, []);

  const branchFromMessage = useCallback(
    async (messageId: string) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      try {
        const { session } = await coreCall("session.branch", { sessionId, messageId });
        dispatch({ type: "session.created", session });
        await activate(session);
      } catch (err) {
        console.error("[core] failed to branch session:", err);
      }
    },
    [activate],
  );

  const exportSession = useCallback(async (format: SessionExportFormat) => {
    const sessionId = activeIdRef.current;
    if (!sessionId) return;
    try {
      const { path } = await coreCall("session.export", { sessionId, format });
      setStatusMessage(`Exported to ${path}`);
      window.setTimeout(() => setStatusMessage(null), 6000);
    } catch (err) {
      console.error("[core] failed to export session:", err);
    }
  }, []);

  const searchSessions = useCallback(async (query: string): Promise<SessionSearchHit[]> => {
    const { hits } = await coreCall("session.search", { query });
    return hits;
  }, []);

  const refreshMcp = useCallback(async () => {
    const [{ servers }, { tools }] = await Promise.all([
      coreCall("mcp.servers.list", {}),
      coreCall("mcp.tools.list", {}).catch(() => ({ tools: [] })),
    ]);
    dispatch({ type: "mcp.servers.loaded", servers });
    dispatch({ type: "mcp.tools.loaded", tools });
  }, []);

  const setSessionMcp = useCallback(
    async (server: string, enabled: boolean, tools?: string[] | null) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      try {
        const result = await coreCall("session.mcp.set", {
          sessionId,
          server,
          enabled,
          ...(tools !== undefined ? { tools } : {}),
        });
        dispatch({ type: "session.mcp.updated", sessionId, servers: result.servers });
      } catch (err) {
        console.error("[core] failed to update session MCP:", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [showError],
  );

  const setSessionSkill = useCallback(
    async (skillId: string, active: boolean) => {
      const sessionId = activeIdRef.current;
      if (!sessionId) return;
      try {
        const result = await coreCall("session.skills.set", { sessionId, skillId, active });
        dispatch({
          type: "session.skills.updated",
          sessionId,
          activeSkillIds: result.activeSkillIds,
        });
      } catch (err) {
        console.error("[core] failed to update session skill:", err);
        showError(err instanceof Error ? err.message : String(err));
      }
    },
    [showError],
  );

  const addMcpServer = useCallback(
    async (name: string, config: McpServerConfig) => {
      try {
        await coreCall("mcp.server.add", { name, config });
      } catch (err) {
        console.error("[core] failed to add MCP server:", err);
      }
      await refreshMcp();
    },
    [refreshMcp],
  );

  const removeMcpServer = useCallback(
    async (name: string) => {
      await coreCall("mcp.server.remove", { name });
      await refreshMcp();
    },
    [refreshMcp],
  );

  const restartMcpServer = useCallback(
    async (name: string) => {
      await coreCall("mcp.server.restart", { name });
      await refreshMcp();
    },
    [refreshMcp],
  );

  const authorizeMcpServer = useCallback(async (name: string) => {
    try {
      await coreCall("mcp.server.authorize", { name });
    } catch (err) {
      console.error("[core] failed to authorize MCP server:", err);
    }
  }, []);

  const respondElicitation = useCallback(
    async (requestId: string, action: McpElicitationAction, content?: Record<string, unknown>) => {
      dispatch({ type: "mcp.elicitation.resolved", requestId });
      try {
        await coreCall("mcp.elicitation.respond", {
          requestId,
          action,
          ...(content !== undefined ? { content } : {}),
        });
      } catch (err) {
        console.error("[core] failed to answer elicitation:", err);
      }
    },
    [],
  );

  const respondPermission = useCallback(
    async (requestId: string, decision: "allow" | "deny", remember: boolean) => {
      await coreCall("permission.respond", { requestId, decision, remember });
    },
    [],
  );

  return (
    <div className="app-shell">
      {sidebarVisible && (
        <SessionSidebar
          projects={state.projects}
          activeProjectId={state.activeProjectId}
          sessions={state.sessions}
          activeId={state.activeId}
          width={sidebarWidth}
          onWidthChange={setSidebarWidth}
          onCollapse={() => setSidebarVisible(false)}
          footer={
            <SidebarFooter
              provider={state.provider}
              activeBackend={activeBackend}
              mcpServers={state.mcpServers}
              coreDied={state.coreDied}
              cliStatus={cliStatus}
              opencodeStatus={state.opencodeStatus}
              onSelectProvider={(provider) => void selectProvider(provider)}
              onSelectBackend={(backend) => void selectBackend(backend)}
              onOpenSettings={openSettings}
              onRestartCore={() => {
                void shell.restartCore();
                window.location.reload();
              }}
            />
          }
          onSelect={(session) => {
            if (window.innerWidth < 760) setSidebarVisible(false);
            void activate(session);
          }}
          onOpenSessionId={(sessionId) => {
            const session = state.sessions.find((candidate) => candidate.id === sessionId);
            if (session) void activate(session);
          }}
          onSearch={searchSessions}
          onCreate={() => void createSession()}
          onDelete={(session) => void deleteSession(session)}
          onSelectProject={(projectId) => void selectProject(projectId)}
          onAddProject={() => setShowProjectModal(true)}
          onDeleteProject={(project) => void deleteProject(project)}
        />
      )}

      <main className="workspace-main">
        <header className="thread-header">
          {!sidebarVisible && (
            <button
              className="icon-button"
              onClick={() => setSidebarVisible(true)}
              aria-label="Open sessions"
            >
              <Icon name="menu" />
            </button>
          )}
          <div className="thread-breadcrumb" title={activeProject?.workdir}>
            <span>{activeProject?.name ?? "jd-harness"}</span>
            <h1>{activeSession?.title || "Welcome to jd-harness"}</h1>
          </div>
          <div className="thread-header-actions">
            {state.activeId && activeBackend === "native" && (
              <button
                className="header-usage"
                onClick={openBtwPanel}
                title="Open BTW side conversation (/btw, /btw:tangent, /btw:ask)"
              >
                BTW{state.btwThreads.length > 0 ? ` (${state.btwThreads.length})` : ""}
              </button>
            )}
            {state.activeId && (
              <button
                className="header-usage"
                aria-label="Usage and session metrics"
                onClick={() => void openUsage()}
              >
                {state.usage ? formatCompactTokens(state.usage) : "Usage"}
              </button>
            )}
            <button
              className="icon-button"
              onClick={() => setShowPanel((value) => !value)}
              aria-label="Toggle workspace panel"
            >
              <Icon name="panel" />
            </button>
          </div>
        </header>

        {state.activeId ? (
          <>
            <Chat
              messages={state.messages}
              calls={state.calls}
              streaming={state.streaming}
              turnActive={state.turnActive}
              turnStatus={state.turnStatus}
              canBranch={activeBackend === "native"}
              onBranch={(messageId) => void branchFromMessage(messageId)}
              onOpenFile={openFileInPanel}
            />
            <Composer
              turnActive={state.turnActive}
              provider={state.provider}
              model={state.model}
              models={state.models}
              activeBackend={activeBackend}
              opencodeModel={state.opencodeModel}
              opencodeModels={state.opencodeModels}
              cliStatus={cliStatus}
              cliModel={activeSession?.cliModel}
              onOpenConnections={() => openSettings("connections")}
              onSelectCliModel={(model) => {
                if (!state.activeId) return;
                void coreCall("session.setCliModel", { sessionId: state.activeId, model })
                  .then(({ session }) => dispatch({ type: "session.updated", session }))
                  .catch((err: unknown) => showError(String(err)));
              }}
              permissionMode={state.permissionMode}
              skills={state.availableSkills}
              activeSkillIds={state.activeSkillIds}
              onToggleSkill={(skillId, active) => setSessionSkill(skillId, active)}
              onSend={(content) => void send(content)}
              onAbort={() => void abort()}
              onSelectModel={(model) => void selectModel(model)}
              onSelectOpenCodeModel={(model) => void selectOpenCodeModel(model)}
              onTogglePermission={() =>
                void setPermissionMode(state.permissionMode === "auto" ? "ask" : "auto")
              }
              onExport={(format) => void exportSession(format)}
            />
          </>
        ) : (
          <div className="empty-workspace">
            <span className="brand-mark" aria-hidden="true">
              jd
            </span>
            <h2>{activeProject ? "Start a focused work session" : "Add your first project"}</h2>
            <p>
              {activeProject
                ? `Chats and agents will work inside ${activeProject.name}.`
                : "Choose a workspace first so every chat has an explicit project boundary."}
            </p>
            <button
              onClick={() => (activeProject ? void createSession() : setShowProjectModal(true))}
            >
              {activeProject ? "New chat" : "Add project"}
            </button>
          </div>
        )}

        {(statusMessage || errorMessage) && (
          <div
            className={`workspace-notice ${errorMessage ? "error" : ""}`}
            role={errorMessage ? "alert" : "status"}
          >
            {errorMessage ?? statusMessage}
          </div>
        )}
      </main>

      {showPanel && (
        <RightPanel
          sessionId={state.activeId}
          workdir={activeSession?.workdir ?? null}
          width={filePanelWidth}
          onWidthChange={setFilePanelWidth}
          fileRequest={fileRequest}
          btwRequest={btwRequest}
          btwContent={
            state.activeId && activeBackend === "native" ? (
              <BtwPanel
                threads={state.btwThreads}
                activeThreadId={state.activeBtwThreadId}
                messages={state.btwMessages}
                calls={state.btwCalls}
                streaming={state.btwStreaming}
                turnActive={state.btwTurnActive}
                onCreate={createBtw}
                onSelect={selectBtw}
                onSend={sendBtw}
                onAbort={abortBtw}
                onClear={clearBtw}
                onDismiss={dismissBtw}
                onHandoff={handoffBtw}
              />
            ) : null
          }
          onClose={() => setShowPanel(false)}
        />
      )}

      {state.permission && (
        <PermissionModal
          request={state.permission}
          session={
            state.sessions.find((session) => session.id === state.permission?.sessionId) ?? null
          }
          onRespond={(requestId, decision, remember) => {
            dispatch({ type: "permission.resolved", requestId });
            void respondPermission(requestId, decision, remember);
          }}
        />
      )}
      {activeBackend === "native" &&
        state.needsApiKey &&
        state.secretKey &&
        state.requiresApiKey && (
          <OnboardingModal
            secretKey={state.secretKey}
            provider={state.provider}
            onSaved={() => dispatch({ type: "onboarding.dismissed" })}
            onProviderChange={(provider) => void selectProvider(provider)}
            onSkip={() => dispatch({ type: "onboarding.dismissed" })}
          />
        )}
      {showSettings && (
        <SettingsModal
          initialTab={settingsTab}
          cliStatuses={cliStatuses}
          onRefreshCli={refreshCli}
          provider={state.provider}
          permissionMode={state.permissionMode}
          agentBackend={state.agentBackend}
          opencodeModel={state.opencodeModel}
          opencodeStatus={state.opencodeStatus}
          servers={state.mcpServers}
          mcpTools={state.mcpTools}
          sessionMcpServers={state.sessionMcpServers}
          activeSessionId={state.activeId}
          activeSessionBackend={activeBackend}
          onSetSessionMcp={(server, enabled, tools) => setSessionMcp(server, enabled, tools)}
          onSelectProvider={(provider) => void useProvider(provider)}
          onSetPermissionMode={(mode) => void setPermissionMode(mode)}
          onSelectBackend={(backend) => void selectBackend(backend)}
          onRefreshOpenCode={() => void refreshOpenCode()}
          onAddServer={(name, config) => void addMcpServer(name, config)}
          onRemoveServer={(name) => void removeMcpServer(name)}
          onRestartServer={(name) => void restartMcpServer(name)}
          onAuthorizeServer={(name) => void authorizeMcpServer(name)}
          onKeySaved={(provider) => void handleKeySaved(provider)}
          onKeyRemoved={handleKeyRemoved}
          onClose={() => setShowSettings(false)}
        />
      )}
      {state.elicitation && (
        <McpElicitationModal
          key={state.elicitation.requestId}
          request={state.elicitation}
          onRespond={(requestId, action, content) =>
            void respondElicitation(requestId, action, content)
          }
        />
      )}
      {showProjectModal && (
        <ProjectModal onCreate={createProject} onClose={() => setShowProjectModal(false)} />
      )}
      {showUsage && (
        <UsagePanel
          sessions={usageBreakdown}
          activeMetrics={activeMetrics}
          onClose={() => setShowUsage(false)}
        />
      )}
    </div>
  );
}

function formatCompactTokens(usage: { inputTokens: number; outputTokens: number }): string {
  const total = usage.inputTokens + usage.outputTokens;
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k tokens` : `${total} tokens`;
}

/** Persisted panel widths (localStorage may be unavailable in tests). */
function loadWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, value));
  } catch {
    return fallback;
  }
}
