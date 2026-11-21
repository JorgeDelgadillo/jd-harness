import { useState } from "react";
import type {
  AgentBackend,
  McpServerStatus,
  ModelInfo,
  OpenCodeStatus,
  PermissionMode,
  SessionExportFormat,
} from "@jd/contracts";
import { PROVIDERS } from "../providers";
import { ModelPicker } from "./ModelPicker";
import type { SettingsTab } from "./SettingsModal";

interface Props {
  provider: string;
  model: string;
  models: ModelInfo[];
  agentBackend: AgentBackend;
  activeBackend: AgentBackend;
  opencodeModel: string;
  opencodeModels: ModelInfo[];
  opencodeStatus: OpenCodeStatus | null;
  permissionMode: PermissionMode;
  mcpServers: McpServerStatus[];
  usage: { inputTokens: number; outputTokens: number } | null;
  activeId: string | null;
  coreDied: boolean;
  statusMessage: string | null;
  errorMessage: string | null;
  onSelectProvider: (provider: string) => void;
  onSelectModel: (model: string) => void;
  onSelectBackend: (backend: AgentBackend) => void;
  onSelectOpenCodeModel: (model: string) => void;
  onTogglePermission: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onOpenUsage: () => void;
  onExport: (format: SessionExportFormat) => void;
  filesOpen: boolean;
  onToggleFiles: () => void;
  onRestartCore: () => void;
}

export function BottomBar({
  provider,
  model,
  models,
  agentBackend,
  activeBackend,
  opencodeModel,
  opencodeModels,
  opencodeStatus,
  permissionMode,
  mcpServers,
  usage,
  activeId,
  coreDied,
  statusMessage,
  errorMessage,
  onSelectProvider,
  onSelectModel,
  onSelectBackend,
  onSelectOpenCodeModel,
  onTogglePermission,
  onOpenSettings,
  onOpenUsage,
  onExport,
  filesOpen,
  onToggleFiles,
  onRestartCore,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const connected = mcpServers.filter((server) => server.state === "connected").length;

  return (
    <footer className="flex items-center gap-2 border-t border-neutral-800 bg-neutral-900/50 px-3 py-1.5 text-[11px] text-neutral-400">
      <select
        value={agentBackend}
        onChange={(event) => onSelectBackend(event.target.value as AgentBackend)}
        className="rounded border border-neutral-800 bg-neutral-950 px-1.5 py-0.5 text-[11px] text-neutral-300 outline-none focus:border-neutral-600"
        title="Default agent for new sessions"
      >
        <option value="native">Native</option>
        <option value="opencode">OpenCode</option>
      </select>
      {activeId && activeBackend !== agentBackend && (
        <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-500">
          this session: {activeBackend}
        </span>
      )}

      {activeBackend === "native" ? (
        <>
          <select
            value={provider}
            onChange={(event) => onSelectProvider(event.target.value)}
            className="rounded border border-neutral-800 bg-neutral-950 px-1.5 py-0.5 text-[11px] text-neutral-300 outline-none focus:border-neutral-600"
            title="Provider"
          >
            {PROVIDERS.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>

          <ModelPicker
            provider={provider}
            model={model}
            models={models}
            onSelect={onSelectModel}
            placement="up"
          />
        </>
      ) : (
        <>
          <ModelPicker
            provider="opencode"
            model={opencodeModel}
            models={opencodeModels}
            onSelect={onSelectOpenCodeModel}
            placement="up"
          />
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] ${
              opencodeStatus?.running && opencodeStatus.authenticated
                ? "bg-emerald-900/50 text-emerald-300"
                : opencodeStatus?.running
                  ? "bg-amber-900/50 text-amber-300"
                  : "bg-neutral-800 text-neutral-500"
            }`}
            title={
              opencodeStatus?.error ??
              (opencodeStatus?.running
                ? opencodeStatus.authenticated
                  ? `OpenCode ${opencodeStatus.version ?? ""}`
                  : "OpenCode is running but not signed in"
                : "OpenCode server is not running")
            }
          >
            {opencodeStatus?.running
              ? opencodeStatus.authenticated
                ? "OpenCode"
                : "OpenCode · login"
              : "OpenCode offline"}
          </span>
        </>
      )}

      <button
        className={`rounded px-1.5 py-0.5 ${
          permissionMode === "auto"
            ? "bg-amber-800/70 text-amber-100 hover:bg-amber-700"
            : "bg-neutral-800 text-neutral-300 hover:bg-neutral-700"
        }`}
        onClick={onTogglePermission}
        title={
          permissionMode === "auto"
            ? "Auto-approve is ON: tools run without asking (explicit deny rules still apply)"
            : "Ask before tools with side effects. Click to auto-approve."
        }
      >
        {permissionMode === "auto" ? "Auto-approve: ON" : "Ask permissions"}
      </button>

      <button
        className="rounded px-1.5 py-0.5 hover:bg-neutral-800 hover:text-neutral-200"
        onClick={() => onOpenSettings("mcp")}
        title="MCP servers"
      >
        MCP {connected}/{mcpServers.length}
      </button>

      <button
        className={`rounded px-1.5 py-0.5 ${
          filesOpen
            ? "bg-neutral-800 text-neutral-200"
            : "hover:bg-neutral-800 hover:text-neutral-200"
        }`}
        onClick={onToggleFiles}
        title="Toggle the right panel (Files / Changes)"
      >
        Panel
      </button>

      {statusMessage && (
        <span className="max-w-[24rem] truncate text-emerald-400" title={statusMessage}>
          {statusMessage}
        </span>
      )}
      {errorMessage && (
        <span className="max-w-[28rem] truncate text-red-400" title={errorMessage}>
          {errorMessage}
        </span>
      )}

      <div className="ml-auto flex items-center gap-2">
        {activeId && (
          <button
            className="rounded px-1.5 py-0.5 hover:bg-neutral-800 hover:text-neutral-200"
            title="Session usage and cost"
            onClick={onOpenUsage}
          >
            {usage
              ? `↓${formatTokens(usage.inputTokens)} ↑${formatTokens(usage.outputTokens)}`
              : "usage"}
          </button>
        )}

        <div className="relative">
          <button
            className="rounded px-1.5 py-0.5 hover:bg-neutral-800 hover:text-neutral-200"
            title="Session export"
            onClick={() => setMenuOpen((value) => !value)}
          >
            ⋯
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
              <div className="absolute bottom-full right-0 z-40 mb-1 w-48 rounded-lg border border-neutral-700 bg-neutral-900 p-1 shadow-xl">
                <button
                  className="block w-full rounded px-2 py-1.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-800"
                  onClick={() => {
                    setMenuOpen(false);
                    onExport("markdown");
                  }}
                >
                  Export Markdown
                </button>
                <button
                  className="block w-full rounded px-2 py-1.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-800"
                  onClick={() => {
                    setMenuOpen(false);
                    onExport("json");
                  }}
                >
                  Export JSON
                </button>
              </div>
            </>
          )}
        </div>

        <button
          className="rounded px-1.5 py-0.5 text-sm hover:bg-neutral-800 hover:text-neutral-200"
          onClick={() => onOpenSettings("connections")}
          title="Settings"
        >
          ⚙
        </button>

        {coreDied ? (
          <button
            className="rounded bg-red-900/60 px-2 py-0.5 text-red-200 hover:bg-red-800"
            onClick={onRestartCore}
          >
            Core offline — restart
          </button>
        ) : (
          <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" title="Core running" />
        )}
      </div>
    </footer>
  );
}

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}
