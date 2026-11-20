import type { ToolCallInfo } from "@jd/contracts";
import { ToolCallCard } from "./ToolCallCard";

/**
 * One collapsed line per user turn. Tool calls from every model iteration
 * are aggregated here instead of rendering a box per assistant step.
 */
export function ToolCallGroup({ calls }: { calls: ToolCallInfo[] }) {
  if (calls.length === 0) return null;

  const failed = calls.filter((call) => call.isError || call.state === "denied").length;
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  const names = [...counts.keys()];
  const summary = names
    .slice(0, 4)
    .map((name) => `${name} ×${counts.get(name) ?? 0}`)
    .join(", ");
  const more = names.length > 4 ? ` +${names.length - 4}` : "";

  return (
    <details className="group w-full">
      <summary className="flex cursor-pointer select-none items-center gap-2 py-0.5 text-[11px] text-neutral-600 hover:text-neutral-400">
        <span className="text-neutral-700">⚙</span>
        <span>
          {calls.length} tool call{calls.length === 1 ? "" : "s"}
        </span>
        <span className="truncate font-mono text-neutral-700">
          {summary}
          {more}
        </span>
        {failed > 0 && <span className="text-red-400/80">{failed} failed</span>}
        <span className="ml-auto text-neutral-700 transition-transform group-open:rotate-90">
          ›
        </span>
      </summary>
      <div className="mt-1 flex flex-col gap-1.5 border-l border-neutral-800/80 pl-3">
        {calls.map((call) => (
          <ToolCallCard key={call.callId} call={call} />
        ))}
      </div>
    </details>
  );
}
