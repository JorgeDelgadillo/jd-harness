import { useState } from "react";
import type { ToolCallInfo, TurnStatusInfo } from "@jd/contracts";

interface Props {
  calls: ToolCallInfo[];
  reasoning: string;
  status: TurnStatusInfo | null;
  hasText: boolean;
}

const STATE_DOT: Record<ToolCallInfo["state"], string> = {
  running: "bg-blue-400 animate-pulse",
  pending: "bg-amber-400 animate-pulse",
  done: "bg-emerald-500",
  failed: "bg-red-500",
  denied: "bg-amber-500",
};

const STATE_LABEL: Record<ToolCallInfo["state"], string> = {
  running: "running",
  pending: "approval",
  done: "done",
  failed: "failed",
  denied: "denied",
};

/**
 * Transient live activity for the current turn: thinking text, tool input
 * previews, and every call's state. Completed calls stay visible until the
 * turn is persisted, so nothing flickers in and out.
 */
export function ToolActivity({ calls, reasoning, status, hasText }: Props) {
  const [showReasoning, setShowReasoning] = useState(true);
  const retry = status?.status === "retry" ? status : null;
  const running = calls.filter((call) => call.state === "running");
  const pending = calls.filter((call) => call.state === "pending");

  if (!retry && calls.length === 0 && reasoning.length === 0 && hasText) return null;

  let label = "Thinking";
  if (retry) label = retry.attempt ? `Retrying (attempt ${retry.attempt})` : "Retrying";
  else if (pending.length > 0) label = "Waiting for approval";
  else if (running.length > 0) label = "Working";
  else if (hasText) label = "Working";
  else if (reasoning.length > 0) label = "Thinking";
  else if (status?.status === "busy") label = "Working";

  return (
    <div className="w-full rounded-md border border-neutral-800 bg-neutral-900/40 text-[11px]">
      <div className="flex items-center gap-2 px-3 py-2">
        <span
          className={`inline-block h-2 w-2 shrink-0 rounded-full ${
            retry ? "bg-amber-400 animate-pulse" : "bg-blue-400 animate-pulse"
          }`}
        />
        <span className={retry ? "text-amber-300" : "text-blue-300"}>{label}</span>
        {calls.length > 0 && (
          <span className="ml-auto shrink-0 text-neutral-600">
            {calls.filter((call) => call.state === "done").length}/{calls.length} tools
          </span>
        )}
        {!retry && reasoning.length > 0 && (
          <button
            className={`${calls.length > 0 ? "" : "ml-auto"} shrink-0 text-neutral-600 hover:text-neutral-300`}
            onClick={() => setShowReasoning((value) => !value)}
            title={showReasoning ? "Hide thinking" : "Show thinking"}
          >
            {showReasoning ? "hide thinking" : "show thinking"}
          </button>
        )}
      </div>

      {retry && retry.message && (
        <div className="border-t border-neutral-800/70 px-3 py-1.5 text-amber-200/80">
          {retry.message}
        </div>
      )}

      {reasoning.length > 0 && showReasoning && (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap border-t border-neutral-800/70 px-3 py-2 font-sans leading-relaxed text-neutral-400">
          {reasoning}
        </pre>
      )}

      {calls.length > 0 && (
        <div className="max-h-56 overflow-auto border-t border-neutral-800/70">
          {calls.map((call) => {
            const detail = call.detail ?? describeInput(call.name, call.input);
            const resultLine =
              call.isError && call.result ? call.result.split("\n")[0]?.slice(0, 120) : null;
            return (
              <div
                key={call.callId}
                className="flex items-center gap-2 border-b border-neutral-800/40 px-3 py-1.5 last:border-b-0"
              >
                <span
                  className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[call.state]}`}
                />
                <span className="shrink-0 font-mono text-neutral-300">{call.name}</span>
                <span
                  className={`min-w-0 flex-1 truncate font-mono ${
                    call.state === "failed" ? "text-red-300/80" : "text-neutral-500"
                  }`}
                  title={detail || undefined}
                >
                  {call.state === "failed" && resultLine ? resultLine : detail}
                </span>
                {call.durationMs !== null && (
                  <span className="shrink-0 text-[10px] text-neutral-600">
                    {formatDuration(call.durationMs)}
                  </span>
                )}
                <span
                  className={`shrink-0 text-[10px] ${
                    call.state === "failed"
                      ? "text-red-400"
                      : call.state === "done"
                        ? "text-emerald-500/80"
                        : "text-neutral-500"
                  }`}
                >
                  {STATE_LABEL[call.state]}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function describeInput(name: string, input: unknown): string {
  if (input == null || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const command = record["command"];
  if (typeof command === "string" && command.length > 0) return `$ ${command}`;
  for (const key of ["path", "file_path", "filePath", "pattern", "url", "query"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  switch (name) {
    case "read":
    case "write":
    case "edit":
      return String(record["path"] ?? "");
    case "grep":
    case "glob":
      return String(record["pattern"] ?? "");
    case "webfetch":
      return String(record["url"] ?? "");
    default: {
      const compact = JSON.stringify(record);
      if (compact === "{}") return "";
      return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
    }
  }
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
