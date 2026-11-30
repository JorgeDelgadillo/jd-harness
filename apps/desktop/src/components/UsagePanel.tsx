import type { SessionMetrics, UsageBreakdown } from "@jd/contracts";

interface Props {
  sessions: UsageBreakdown[];
  activeMetrics?: SessionMetrics | null;
  onClose: () => void;
}

function formatCost(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(5)}`;
  return `$${value.toFixed(4)}`;
}

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function UsagePanel({ sessions, activeMetrics, onClose }: Props) {
  const totals = sessions.reduce(
    (acc, session) => ({
      turns: acc.turns + session.turns,
      inputTokens: acc.inputTokens + session.inputTokens,
      outputTokens: acc.outputTokens + session.outputTokens,
      costUsd: acc.costUsd + session.costUsd,
      unpricedTurns: acc.unpricedTurns + session.unpricedTurns,
    }),
    { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, unpricedTurns: 0 },
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-neutral-700 bg-neutral-900 shadow-xl">
        <div className="flex items-center justify-between border-b border-neutral-800 px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold text-neutral-100">Usage &amp; cost</h2>
            <p className="mt-0.5 text-[11px] text-neutral-500">
              Local log; prices are list estimates and may differ from your invoice.
            </p>
          </div>
          <button className="text-neutral-500 hover:text-neutral-200" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {activeMetrics && (
            <div
              className="mb-3 rounded-lg border border-neutral-800 bg-neutral-950/80 px-3 py-2.5"
              aria-label="Active session metrics"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
                Active session metrics
              </div>
              <div className="mt-1.5 grid grid-cols-3 gap-2 text-[11px] text-neutral-300">
                <div>
                  <span className="text-neutral-500">Turns:</span> {activeMetrics.turns}
                </div>
                <div>
                  <span className="text-neutral-500">Compactions:</span> {activeMetrics.compactions}
                </div>
                <div>
                  <span className="text-neutral-500">Retries:</span> {activeMetrics.retries}
                </div>
                <div>
                  <span className="text-neutral-500">Manual interventions:</span>{" "}
                  {activeMetrics.manualInterventions}
                </div>
                <div>
                  <span className="text-neutral-500">Permissions:</span>{" "}
                  {activeMetrics.permissionPrompts} ({activeMetrics.permissionDenials} denied)
                </div>
                <div>
                  <span className="text-neutral-500">Aborts:</span> {activeMetrics.aborts}
                </div>
              </div>
            </div>
          )}

          {sessions.length === 0 && (
            <p className="py-6 text-center text-xs text-neutral-500">
              No usage recorded yet. Send a message to populate the log.
            </p>
          )}

          <div className="flex flex-col gap-3">
            {sessions.map((session) => (
              <div
                key={session.sessionId}
                className="rounded-lg border border-neutral-800 bg-neutral-950/60 px-3 py-2"
              >
                <div className="flex items-baseline gap-2">
                  <span className="truncate text-xs font-medium text-neutral-200">
                    {session.title || "Untitled"}
                  </span>
                  <span className="ml-auto text-xs text-emerald-400">
                    {formatCost(session.costUsd)}
                  </span>
                </div>
                <p className="mt-0.5 text-[10px] text-neutral-500">
                  {session.turns} turn{session.turns === 1 ? "" : "s"} · ↓
                  {formatTokens(session.inputTokens)} ↑{formatTokens(session.outputTokens)}
                  {session.unpricedTurns > 0 &&
                    ` · ${session.unpricedTurns} unpriced turn${
                      session.unpricedTurns === 1 ? "" : "s"
                    }`}
                </p>
                <div className="mt-2 flex flex-col gap-1 border-t border-neutral-800/70 pt-1.5">
                  {session.byModel.map((model) => (
                    <div
                      key={`${model.provider}:${model.model}`}
                      className="flex items-center gap-2 text-[10px] text-neutral-500"
                    >
                      <span className="w-20 shrink-0 uppercase tracking-wide text-neutral-600">
                        {model.provider}
                      </span>
                      <span className="truncate font-mono text-neutral-400">{model.model}</span>
                      <span className="ml-auto shrink-0">
                        ↓{formatTokens(model.inputTokens)} ↑{formatTokens(model.outputTokens)}
                      </span>
                      <span className="w-16 shrink-0 text-right text-neutral-400">
                        {model.unpricedTurns > 0 && model.costUsd === 0
                          ? "unpriced"
                          : formatCost(model.costUsd)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-neutral-800 px-5 py-3 text-xs text-neutral-400">
          <span>
            {totals.turns} turn{totals.turns === 1 ? "" : "s"} · ↓{formatTokens(totals.inputTokens)}{" "}
            ↑{formatTokens(totals.outputTokens)}
            {totals.unpricedTurns > 0 && ` · ${totals.unpricedTurns} unpriced`}
          </span>
          <span className="font-medium text-emerald-400">{formatCost(totals.costUsd)}</span>
        </div>
      </div>
    </div>
  );
}
