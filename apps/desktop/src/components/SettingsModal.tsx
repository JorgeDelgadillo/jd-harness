import { CliCard } from "./settings/CliCard";
import { cliAgents, type CliStatuses } from "../cliAgents";
import { useEffect, useState } from "react";
import type {
  AgentBackend,
  CliBackend,
  McpServerConfig,
  McpServerStatus,
  McpToolInfo,
  OpenCodeStatus,
  PermissionMode,
  SessionMcpServer,
} from "@jd/contracts";
import { McpPanel } from "./McpPanel";
import { GeneralSettingsTab } from "./settings/GeneralSettingsTab";
import { NativeProvidersSection } from "./settings/NativeProvidersSection";
import { OpenCodeCard } from "./settings/OpenCodeCard";

export type SettingsTab = "connections" | "mcp" | "general";

interface Props {
  initialTab: SettingsTab;
  cliStatuses: CliStatuses;
  onRefreshCli: (backend: CliBackend) => void;
  provider: string;
  permissionMode: PermissionMode;
  agentBackend: AgentBackend;
  opencodeModel: string;
  opencodeStatus: OpenCodeStatus | null;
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
  onSelectProvider: (provider: string) => void;
  onSetPermissionMode: (mode: PermissionMode) => void;
  onSelectBackend: (backend: AgentBackend) => void;
  onRefreshOpenCode: () => void;
  onAddServer: (name: string, config: McpServerConfig) => void;
  onRemoveServer: (name: string) => void;
  onRestartServer: (name: string) => void;
  onAuthorizeServer: (name: string) => void;
  onKeySaved: (provider: string) => void;
  onKeyRemoved: (provider: string) => void;
  onClose: () => void;
}

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: "connections", label: "Connections" },
  { id: "mcp", label: "MCP servers" },
  { id: "general", label: "General" },
];

export function SettingsModal({
  initialTab,
  cliStatuses,
  onRefreshCli,
  provider,
  permissionMode,
  agentBackend,
  opencodeModel,
  opencodeStatus,
  servers,
  mcpTools = [],
  sessionMcpServers = [],
  activeSessionId = null,
  activeSessionBackend = "native",
  onSetSessionMcp,
  onSelectProvider,
  onSetPermissionMode,
  onSelectBackend,
  onRefreshOpenCode,
  onAddServer,
  onRemoveServer,
  onRestartServer,
  onAuthorizeServer,
  onKeySaved,
  onKeyRemoved,
  onClose,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (tab === "connections") cliAgents.forEach(onRefreshCli);
  }, [tab, onRefreshCli]);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-neutral-700 bg-neutral-900 shadow-xl">
        <div className="flex items-center gap-1 border-b border-neutral-800 px-4 py-2">
          <h2 className="mr-3 text-sm font-semibold text-neutral-100">Settings</h2>
          {TABS.map((entry) => (
            <button
              key={entry.id}
              className={`rounded px-2 py-1 text-xs ${
                tab === entry.id
                  ? "bg-neutral-800 text-neutral-100"
                  : "text-neutral-500 hover:text-neutral-300"
              }`}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
          <button className="ml-auto text-neutral-500 hover:text-neutral-200" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {tab === "connections" && (
            <div className="h-full overflow-y-auto px-5 py-4">
              <p className="text-[10px] uppercase tracking-wide text-neutral-600">Agent</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <button
                  className={`rounded-lg border px-3 py-2 text-left ${
                    agentBackend === "native"
                      ? "border-emerald-800/70 bg-emerald-950/10"
                      : "border-neutral-800 bg-neutral-950/40 hover:border-neutral-700"
                  }`}
                  onClick={() => onSelectBackend("native")}
                >
                  <span className="flex items-center gap-2">
                    <span className="text-sm text-neutral-200">Native</span>
                    {agentBackend === "native" && (
                      <span className="rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] uppercase text-emerald-300">
                        new sessions default
                      </span>
                    )}
                  </span>
                  <p className="mt-0.5 text-[11px] text-neutral-500">
                    jd-harness owns the loop, native tools, MCP, and provider keys.
                  </p>
                </button>

                <OpenCodeCard
                  agentBackend={agentBackend}
                  opencodeModel={opencodeModel}
                  opencodeStatus={opencodeStatus}
                  onSelectBackend={onSelectBackend}
                  onRefreshOpenCode={onRefreshOpenCode}
                  onMessage={setMessage}
                  onError={setError}
                />
                {cliAgents.map((agent) => (
                  <CliCard
                    key={agent}
                    backend={agent}
                    selected={agentBackend === agent}
                    status={cliStatuses[agent]}
                    onSelect={() => onSelectBackend(agent)}
                    onRefresh={() => onRefreshCli(agent)}
                  />
                ))}
              </div>

              <NativeProvidersSection
                provider={provider}
                agentBackend={agentBackend}
                message={message}
                error={error}
                onSelectProvider={onSelectProvider}
                onKeySaved={onKeySaved}
                onKeyRemoved={onKeyRemoved}
                onMessage={setMessage}
                onError={setError}
              />
            </div>
          )}

          {tab === "mcp" && (
            <div className="h-full">
              <McpPanel
                embedded
                servers={servers}
                mcpTools={mcpTools}
                sessionMcpServers={sessionMcpServers}
                activeSessionId={activeSessionId}
                activeSessionBackend={activeSessionBackend}
                {...(onSetSessionMcp ? { onSetSessionMcp } : {})}
                onAdd={onAddServer}
                onRemove={onRemoveServer}
                onRestart={onRestartServer}
                onAuthorize={onAuthorizeServer}
              />
            </div>
          )}

          {tab === "general" && (
            <GeneralSettingsTab
              permissionMode={permissionMode}
              onSetPermissionMode={onSetPermissionMode}
            />
          )}
        </div>
      </div>
    </div>
  );
}
