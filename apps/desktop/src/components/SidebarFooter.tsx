import { backendNames, isCli, cliAgents, connectionLabel } from "../cliAgents";
import type { CliStatus } from "@jd/contracts";
import type { AgentBackend, McpServerStatus, OpenCodeStatus } from "@jd/contracts";
import { PROVIDERS } from "../providers";
import { Icon } from "./Icon";
import type { SettingsTab } from "./SettingsModal";

interface Props {
  provider: string;
  activeBackend: AgentBackend;
  mcpServers: McpServerStatus[];
  coreDied: boolean;
  cliStatus?: CliStatus | undefined;
  opencodeStatus?: OpenCodeStatus | null;
  onSelectBackend: (backend: AgentBackend) => void;
  onSelectProvider: (provider: string) => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onRestartCore: () => void;
}

export function SidebarFooter({
  provider,
  activeBackend,
  mcpServers,
  coreDied,
  opencodeStatus,
  cliStatus,
  onSelectBackend,
  onSelectProvider,
  onOpenSettings,
  onRestartCore,
}: Props) {
  const connected = mcpServers.filter((server) => server.state === "connected").length;

  return (
    <div className="sidebar-connections">
      <div className="sidebar-connection-row">
        <select
          aria-label="Agent backend"
          className="connection-select"
          value={activeBackend}
          onChange={(event) => onSelectBackend(event.target.value as AgentBackend)}
          title="Agent for the active session"
        >
          <option value="native">Native</option>
          <option value="opencode">OpenCode</option>
          {cliAgents.map((agent) => (
            <option value={agent} key={agent}>
              {backendNames[agent]}
            </option>
          ))}
        </select>
        <button
          className="icon-button settings-button"
          onClick={() => onOpenSettings("connections")}
          aria-label="Settings"
        >
          <Icon name="settings" />
        </button>
      </div>

      <div className="sidebar-connection-row">
        {activeBackend === "native" ? (
          <select
            aria-label="Native provider"
            className="connection-select"
            value={provider}
            onChange={(event) => onSelectProvider(event.target.value)}
            title="Native provider"
          >
            {PROVIDERS.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        ) : isCli(activeBackend) ? (
          <button
            className="opencode-connection"
            title={cliStatus?.error ?? "Manage connection"}
            onClick={() => onOpenSettings("connections")}
          >
            {backendNames[activeBackend]} · {connectionLabel(cliStatus)}
          </button>
        ) : (
          <span className="opencode-connection" title={opencodeStatus?.error ?? undefined}>
            {opencodeStatus?.running
              ? opencodeStatus.authenticated
                ? "OpenCode connected"
                : "OpenCode · login"
              : "OpenCode offline"}
          </span>
        )}
        <button className="connection-action" onClick={() => onOpenSettings("mcp")}>
          MCP {connected}/{mcpServers.length}
        </button>
      </div>

      <div className="sidebar-connection-row core-row">
        {coreDied ? (
          <button className="core-restart" onClick={onRestartCore} aria-label="Restart core">
            Core offline · Restart core
          </button>
        ) : (
          <span className="core-status">Core healthy</span>
        )}
      </div>
    </div>
  );
}
