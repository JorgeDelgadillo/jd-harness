import type { ToolCallInfo } from "@jd/contracts";

const STATE_STYLES: Record<ToolCallInfo["state"], string> = {
  pending: "bg-neutral-700 text-neutral-300",
  running: "bg-blue-900/70 text-blue-200 animate-pulse",
  done: "bg-emerald-900/60 text-emerald-200",
  failed: "bg-red-900/60 text-red-200",
  denied: "bg-amber-900/60 text-amber-200",
};

export function ToolCallCard({ call }: { call: ToolCallInfo }) {
  return (
    <div className="w-full rounded-lg border border-neutral-700/80 bg-neutral-900/60">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="font-mono text-xs text-neutral-200">{call.name}</span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${STATE_STYLES[call.state]}`}>
          {call.state}
        </span>
        {call.durationMs !== null && (
          <span className="text-[10px] text-neutral-500">{formatDuration(call.durationMs)}</span>
        )}
        <span className="ml-auto truncate font-mono text-[10px] text-neutral-600">{call.callId.slice(0, 8)}</span>
      </div>
      <details className="group">
        <summary className="cursor-pointer select-none px-3 pb-2 text-[11px] text-neutral-500 hover:text-neutral-300">
          details
        </summary>
        <div className="space-y-2 border-t border-neutral-800 px-3 py-2">
          <div>
            <p className="mb-1 text-[10px] uppercase tracking-wide text-neutral-500">input</p>
            <pre className="max-h-40 overflow-auto rounded bg-neutral-950 p-2 text-[11px] leading-relaxed text-neutral-300">
              {JSON.stringify(call.input, null, 2)}
            </pre>
          </div>
          {call.result !== null && (
            <div>
              <p className="mb-1 text-[10px] uppercase tracking-wide text-neutral-500">result</p>
              <pre
                className={`max-h-60 overflow-auto rounded bg-neutral-950 p-2 text-[11px] leading-relaxed ${
                  call.isError ? "text-red-300" : "text-neutral-300"
                }`}
              >
                {call.result}
              </pre>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
