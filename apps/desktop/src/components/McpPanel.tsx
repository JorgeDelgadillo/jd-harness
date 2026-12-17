import { shell } from "../api";
import { useState } from "react";
import type {
  AgentBackend,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
  SessionMcpServer,
} from "@jd/contracts";

interface Props {
  servers: McpServerStatus[];
  mcpTools?: McpToolInfo[];
  sessionMcpServers?: SessionMcpServer[];
  activeSessionId?: string | null;
  activeSessionBackend?: AgentBackend;
  onSetSessionMcp?: (
    server: string,
    enabled: boolean,
    tools?: string[] | null,
  ) => Promise<void> | void;
  onAdd: (name: string, config: McpServerConfig) => void;
  onRemove: (name: string) => void;
  onRestart: (name: string) => void;
  onAuthorize: (name: string) => void;
  onClose?: () => void;
  /** Render inside the settings modal instead of a standalone overlay. */
  embedded?: boolean;
}

const STATE_STYLES: Record<McpServerStatus["state"], string> = {
  starting: "bg-blue-900/70 text-blue-200 animate-pulse",
  connected: "bg-emerald-900/60 text-emerald-200",
  auth_required: "bg-amber-900/60 text-amber-200",
  failed: "bg-red-900/60 text-red-200",
  stopped: "bg-neutral-700 text-neutral-300",
};

type Mode = "stdio" | "http";

export function McpPanel({
  servers,
  mcpTools = [],
  sessionMcpServers = [],
  activeSessionId = null,
  activeSessionBackend = "native",
  onSetSessionMcp,
  onAdd,
  onRemove,
  onRestart,
  onAuthorize,
  onClose,
  embedded = false,
}: Props) {
  const [mode, setMode] = useState<Mode>("stdio");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [oauth, setOauth] = useState(true);
  const [clientMetadataUrl, setClientMetadataUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  const [updatingServer, setUpdatingServer] = useState<string | null>(null);

  const updateSessionMcp = async (server: string, enabled: boolean, tools?: string[] | null) => {
    if (!onSetSessionMcp || updatingServer === server) return;
    setUpdatingServer(server);
    try {
      await onSetSessionMcp(server, enabled, tools);
    } finally {
      setUpdatingServer((current) => (current === server ? null : current));
    }
  };

  const reset = () => {
    setName("");
    setCommand("");
    setArgs("");
    setUrl("");
    setOauth(true);
    setClientMetadataUrl("");
  };

  const submit = () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Name is required.");
      return;
    }

    let config: McpServerConfig;
    if (mode === "stdio") {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        setError("Command is required.");
        return;
      }
      config = {
        command: trimmedCommand,
        args: args.trim().length > 0 ? args.trim().split(/\s+/) : [],
      };
    } else {
      const trimmedUrl = url.trim();
      if (!trimmedUrl) {
        setError("URL is required.");
        return;
      }
      if (
        oauth &&
        (!trimmedUrl.startsWith("https://") || !clientMetadataUrl.trim().startsWith("https://"))
      ) {
        setError(
          "OAuth needs HTTPS URLs for both the MCP server and the client metadata document.",
        );
        return;
      }
      config = {
        url: trimmedUrl,
        auth: oauth ? "oauth" : "none",
        ...(oauth && clientMetadataUrl.trim().length > 0
          ? { clientMetadataUrl: clientMetadataUrl.trim() }
          : {}),
      };
    }

    setError(null);
    onAdd(trimmedName, config);
    reset();
  };

  return (
    <div
      className={
        embedded
          ? "flex h-full flex-col overflow-hidden"
          : "fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      }
    >
      <div
        className={
          embedded
            ? "flex h-full w-full flex-col overflow-hidden"
            : "flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg border border-neutral-700 bg-neutral-900 shadow-xl"
        }
      >
        {!embedded && (
          <div className="flex items-center justify-between border-b border-neutral-800 px-5 py-3">
            <h2 className="text-sm font-semibold text-neutral-100">MCP servers</h2>
            <button className="text-neutral-500 hover:text-neutral-200" onClick={onClose}>
              ✕
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {servers.length === 0 && (
            <p className="py-4 text-xs text-neutral-500">
              No servers configured. Add one below — its tools appear in the agent loop as
              <span className="font-mono"> name_tool</span> and ask for permission by default.
            </p>
          )}
          <div className="flex flex-col gap-2">
            {servers.map((server) => {
              const sessionEntry = sessionMcpServers.find((item) => item.server === server.name);
              const enabledInSession = sessionEntry !== undefined;
              const serverTools = mcpTools.filter((tool) => tool.server === server.name);
              const canToggleSession =
                Boolean(activeSessionId) &&
                activeSessionBackend === "native" &&
                Boolean(onSetSessionMcp);

              return (
                <div
                  key={server.name}
                  className="rounded-lg border border-neutral-800 bg-neutral-950/60 px-3 py-2"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-neutral-200">{server.name}</span>
                    <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] uppercase text-neutral-400">
                      {server.transport}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${STATE_STYLES[server.state]}`}
                    >
                      {server.state}
                    </span>
                    <span className="text-[10px] text-neutral-500">
                      {server.toolCount} tool{server.toolCount === 1 ? "" : "s"}
                    </span>
                    <span className="ml-auto flex items-center gap-1">
                      {canToggleSession && (
                        <label className="mr-1 flex cursor-pointer items-center gap-1 text-[11px] text-neutral-300">
                          <input
                            type="checkbox"
                            checked={enabledInSession}
                            disabled={updatingServer === server.name}
                            onChange={(event) =>
                              void updateSessionMcp(server.name, event.target.checked, null)
                            }
                          />
                          <span>Session</span>
                        </label>
                      )}
                      {server.state === "auth_required" && (
                        <button
                          className="rounded bg-amber-700 px-2 py-0.5 text-[11px] text-white hover:bg-amber-600"
                          onClick={() => onAuthorize(server.name)}
                          disabled={Boolean(server.authUrl)}
                        >
                          {server.authUrl ? "Waiting…" : "Authorize"}
                        </button>
                      )}
                      <button
                        className="rounded px-2 py-0.5 text-[11px] text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                        onClick={() => onRestart(server.name)}
                      >
                        restart
                      </button>
                      <button
                        className="rounded px-2 py-0.5 text-[11px] text-red-400/80 hover:bg-red-900/40 hover:text-red-300"
                        onClick={() => onRemove(server.name)}
                      >
                        remove
                      </button>
                    </span>
                  </div>
                  {canToggleSession && enabledInSession && serverTools.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-neutral-800/80 pt-2">
                      {serverTools.map((tool) => {
                        const selected =
                          sessionEntry.tools === null ||
                          sessionEntry.tools.includes(tool.name) ||
                          sessionEntry.tools.includes(tool.prefixedName);
                        return (
                          <label
                            key={tool.prefixedName}
                            className="flex cursor-pointer items-center gap-1 rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] text-neutral-300"
                            title={tool.description}
                          >
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={updatingServer === server.name}
                              onChange={(event) => {
                                const current =
                                  sessionEntry.tools ?? serverTools.map((entry) => entry.name);
                                const next = event.target.checked
                                  ? [...new Set([...current, tool.name])]
                                  : current.filter(
                                      (name) => name !== tool.name && name !== tool.prefixedName,
                                    );
                                const allSelected = serverTools.every(
                                  (entry) =>
                                    next.includes(entry.name) || next.includes(entry.prefixedName),
                                );
                                void updateSessionMcp(
                                  server.name,
                                  next.length > 0,
                                  allSelected ? null : next,
                                );
                              }}
                            />
                            <span>{tool.name}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  {server.error && (
                    <p className="mt-1 truncate text-[11px] text-red-400" title={server.error}>
                      {server.error}
                    </p>
                  )}
                  {server.state === "auth_required" && server.authUrl && (
                    <p className="mt-1 text-[11px] text-amber-300/90">
                      Browser authorization needed.{" "}
                      <button
                        className="underline"
                        onClick={() => {
                          if (server.authUrl)
                            void shell
                              .openExternal(server.authUrl)
                              .catch((err) => setError(String(err)));
                        }}
                      >
                        Open the authorization page
                      </button>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="border-t border-neutral-800 px-5 py-3">
          <div className="mb-2 flex items-center gap-2">
            <p className="text-[11px] uppercase tracking-wide text-neutral-500">Add server</p>
            <div className="ml-auto flex rounded border border-neutral-800 p-0.5">
              {(["stdio", "http"] as const).map((value) => (
                <button
                  key={value}
                  className={`rounded px-2 py-0.5 text-[11px] ${
                    mode === value
                      ? "bg-neutral-700 text-neutral-100"
                      : "text-neutral-400 hover:text-neutral-200"
                  }`}
                  onClick={() => {
                    setMode(value);
                    setError(null);
                  }}
                >
                  {value === "stdio" ? "Local (stdio)" : "Remote (HTTP)"}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex gap-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="name (e.g. demo)"
                className="w-1/3 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
              />
              {mode === "stdio" ? (
                <input
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="command (e.g. node)"
                  className="flex-1 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
                />
              ) : (
                <input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/mcp"
                  className="flex-1 rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
                />
              )}
            </div>

            {mode === "stdio" ? (
              <input
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder="args, space-separated (e.g. /path/to/servers/demo/dist/index.js)"
                className="rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
              />
            ) : (
              <>
                <label className="flex items-center gap-2 text-xs text-neutral-300">
                  <input
                    type="checkbox"
                    checked={oauth}
                    onChange={(e) => setOauth(e.target.checked)}
                  />
                  Use OAuth 2.1 (authorization code + PKCE)
                </label>
                <input
                  value={clientMetadataUrl}
                  onChange={(e) => setClientMetadataUrl(e.target.value)}
                  disabled={!oauth}
                  placeholder="HTTPS client metadata URL (required for OAuth)"
                  className="rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-200 outline-none focus:border-neutral-600"
                />
              </>
            )}

            {error && <p className="text-[11px] text-red-400">{error}</p>}
            <button
              className="self-end rounded bg-emerald-700 px-3 py-1.5 text-xs text-white hover:bg-emerald-600"
              onClick={submit}
            >
              Add server
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
