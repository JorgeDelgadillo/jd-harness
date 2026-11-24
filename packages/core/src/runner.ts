import type { AgentBackend, CoreEventMap, CoreEventName, Session } from "@jd/contracts";
import type { Storage } from "@jd/storage";

/**
 * Shared context given by the Engine to any backend runner.
 * Keeps Engine as the single owner of sessions, events, and active turns.
 */
export interface RunnerContext {
  storage: Storage;
  emit: <N extends CoreEventName>(event: N, params: CoreEventMap[N]) => void;
  onTurnFinished: (sessionId: string) => void;
}

export interface PermissionReply {
  requestId: string;
  decision: "allow" | "deny";
  remember: boolean;
}

/**
 * Execution contract for an agent backend (native loop, OpenCode, and
 * future backends such as Claude Code or Codex).
 */
export interface TurnRunner {
  readonly backend: AgentBackend;
  runTurn(session: Session, userContent: string, abort: AbortController): Promise<void>;
  abortSession(sessionId: string): void;
  respondPermission(params: PermissionReply): boolean;
}
