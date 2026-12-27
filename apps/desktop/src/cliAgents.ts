import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentBackend, CliBackend, CliStatus, ModelInfo } from "@jd/contracts";
import { coreCall } from "./api";

export const cliAgents = ["codex", "claude", "antigravity"] as const;
export const backendNames = {
  native: "Native",
  opencode: "OpenCode",
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Google Antigravity",
} satisfies Record<AgentBackend, string>;
export function isCli(backend: AgentBackend): backend is CliBackend {
  return cliAgents.some((agent) => agent === backend);
}
export type CliStatuses = Partial<Record<CliBackend, CliStatus>>;
export const defaultModel: ModelInfo = {
  id: "default",
  name: "CLI default",
  contextLength: null,
  inputPricePerMTok: null,
  outputPricePerMTok: null,
};
export function connectionLabel(status?: CliStatus) {
  if (!status) return "Checking…";
  if (!status.available) return "Unavailable";
  if (status.authenticated === false) return "Sign in required";
  if (status.authenticated === null) return "Login unknown";
  return "Connected";
}
export function useCliAgents(active: AgentBackend) {
  const [statuses, setStatuses] = useState<CliStatuses>({});
  const busy = useRef(new Set<CliBackend>());
  const refresh = useCallback(async (backend: CliBackend) => {
    if (busy.current.has(backend)) return;
    busy.current.add(backend);
    setStatuses((prev) => ({ ...prev, [backend]: undefined }));
    try {
      const status = await coreCall("cli.status", { backend });
      setStatuses((prev) => ({ ...prev, [backend]: status }));
    } catch {
      setStatuses((prev) => ({
        ...prev,
        [backend]: {
          available: false,
          authenticated: null,
          version: null,
          models: [],
          error: "CLI agents require the embedded Rust core. Restart it and try again.",
        },
      }));
    } finally {
      busy.current.delete(backend);
    }
  }, []);
  useEffect(() => {
    if (isCli(active)) void refresh(active);
  }, [active, refresh]);
  return { statuses, refresh };
}
