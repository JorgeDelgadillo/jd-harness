import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  CoreEvent,
  CoreEventMap,
  McpElicitationAction,
  McpServerConfig,
  Session,
} from "@jd/contracts";
import { coreCall, onCoreEvent, shell } from "./api";
import { initialState, reducer, type Action } from "./state";
import { SessionSidebar } from "./components/SessionSidebar";
import { Chat } from "./components/Chat";
import { Composer } from "./components/Composer";
import { PermissionModal } from "./components/PermissionModal";
import { OnboardingModal } from "./components/OnboardingModal";
import { ModelPicker } from "./components/ModelPicker";
import { McpPanel } from "./components/McpPanel";
import { McpElicitationModal } from "./components/McpElicitationModal";

function handleCoreEvent(
  event: CoreEvent,
  activeId: string | null,
  dispatch: React.Dispatch<Action>,
): void {
  switch (event.event) {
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
      if (params.level === "error") console.error("[core]", params.message);
      break;
    }
  }
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [showMcp, setShowMcp] = useState(false);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = state.activeId;

  const activate = useCallback(async (session: Session) => {
    const result = await coreCall("session.open", { sessionId: session.id });
    dispatch({ type: "session.activated", sessionId: session.id, messages: result.messages });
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
        handleCoreEvent(event, activeIdRef.current, dispatch);
      });
      if (disposed) {
        unlisten();
        return;
      }

      const { sessions } = await coreCall("session.list", {});
      if (disposed) return;
      dispatch({ type: "sessions.loaded", sessions });

      const config = await coreCall("config.get", {});
      if (disposed) return;
      dispatch({
        type: "config.loaded",
        provider: config.provider,
        model: config.model,
        secretKey: config.secretKey,
      });

      const exists = await shell.secretExists(config.secretKey).catch((err: unknown) => {
        console.error("[shell] keychain unavailable:", err);
        return false;
      });
      if (disposed) return;
      if (!exists) dispatch({ type: "secrets.missing", key: config.secretKey });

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

      const first = sessions[0];
      if (first) void activate(first);
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [activate]);

  const createSession = useCallback(async () => {
    const session = await coreCall("session.create", {});
    dispatch({ type: "session.created", session });
    await activate(session);
  }, [activate]);

  const deleteSession = useCallback(
    async (session: Session) => {
      await coreCall("session.delete", { sessionId: session.id });
      dispatch({ type: "session.deleted", sessionId: session.id });
    },
    [],
  );

  const send = useCallback(async (content: string) => {
    const sessionId = activeIdRef.current;
    if (!sessionId) return;
    dispatch({ type: "turn.started" });
    try {
      await coreCall("message.send", { sessionId, content });
    } catch (err) {
      dispatch({ type: "turn.ended" });
      console.error("send failed", err);
    }
  }, []);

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

  const refreshMcp = useCallback(async () => {
    const { servers } = await coreCall("mcp.servers.list", {});
    dispatch({ type: "mcp.servers.loaded", servers });
  }, []);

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

  const authorizeMcpServer = useCallback(
    async (name: string) => {
      try {
        await coreCall("mcp.server.authorize", { name });
      } catch (err) {
        console.error("[core] failed to authorize MCP server:", err);
      }
    },
    [],
  );

  const respondElicitation = useCallback(
    async (
      requestId: string,
      action: McpElicitationAction,
      content?: Record<string, unknown>,
    ) => {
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

  const activeSession = state.sessions.find((s) => s.id === state.activeId) ?? null;

  return (
    <div className="flex h-screen overflow-hidden bg-neutral-950 text-neutral-200">
      <SessionSidebar
        sessions={state.sessions}
        activeId={state.activeId}
        onSelect={(session) => void activate(session)}
        onCreate={() => void createSession()}
        onDelete={(session) => void deleteSession(session)}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-neutral-800 px-4 py-2 text-xs text-neutral-400">
          <div className="min-w-0">
            <span className="truncate font-medium text-neutral-300">
              {activeSession?.title || "jd-harness"}
            </span>
            <span className="ml-3">
              <ModelPicker
                provider={state.provider}
                model={state.model}
                models={state.models}
                onSelect={(model) => void selectModel(model)}
              />
            </span>
            <button
              className="ml-2 rounded bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-700"
              onClick={() => setShowMcp(true)}
              title="Manage MCP servers"
            >
              MCP
              {state.mcpServers.length > 0 && (
                <span className="ml-1 text-neutral-500">
                  {state.mcpServers.filter((s) => s.state === "connected").length}/
                  {state.mcpServers.length}
                </span>
              )}
            </button>
          </div>
          <div className="flex items-center gap-3">
            {state.usage && (
              <span title="Session token usage">
                ↓{formatTokens(state.usage.inputTokens)} ↑{formatTokens(state.usage.outputTokens)}
              </span>
            )}
            {state.coreDied ? (
              <button
                className="rounded bg-red-900/60 px-2 py-1 text-red-200 hover:bg-red-800"
                onClick={() => {
                  void shell.restartCore();
                  window.location.reload();
                }}
              >
                Core offline — restart
              </button>
            ) : (
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" title="Core running" />
            )}
          </div>
        </header>

        {state.activeId ? (
          <>
            <Chat messages={state.messages} calls={state.calls} streaming={state.streaming} />
            <Composer turnActive={state.turnActive} onSend={(c) => void send(c)} onAbort={() => void abort()} />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-neutral-600">
            Create a session to start working.
          </div>
        )}
      </main>

      {state.permission && (
        <PermissionModal
          request={state.permission}
          onRespond={(requestId, decision, remember) => {
            dispatch({ type: "permission.resolved", requestId });
            void respondPermission(requestId, decision, remember);
          }}
        />
      )}
      {state.needsApiKey && state.secretKey && (
        <OnboardingModal
          secretKey={state.secretKey}
          provider={state.provider}
          onSaved={() => dispatch({ type: "onboarding.dismissed" })}
        />
      )}
      {showMcp && (
        <McpPanel
          servers={state.mcpServers}
          onAdd={(name, config) => void addMcpServer(name, config)}
          onRemove={(name) => void removeMcpServer(name)}
          onRestart={(name) => void restartMcpServer(name)}
          onAuthorize={(name) => void authorizeMcpServer(name)}
          onClose={() => setShowMcp(false)}
        />
      )}
      {state.elicitation && (
        <McpElicitationModal
          request={state.elicitation}
          onRespond={(requestId, action, content) =>
            void respondElicitation(requestId, action, content)
          }
        />
      )}
    </div>
  );
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
