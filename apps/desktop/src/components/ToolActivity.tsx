import type { ToolCallInfo } from "@jd/contracts";

/** Transient strip: the tool currently waiting for approval or running. */
export function ToolActivity({ calls }: { calls: ToolCallInfo[] }) {
  const call = calls[calls.length - 1];
  if (!call) return null;
  const detail = describeInput(call.name, call.input);

  return (
    <div className="flex items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900/40 px-3 py-2 text-[11px]">
      <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-blue-400" />
      <span className={call.state === "pending" ? "text-amber-300" : "text-blue-300"}>
        {call.state === "pending" ? "waiting for approval" : "running"}
      </span>
      <span className="font-mono text-neutral-300">{call.name}</span>
      <span className="truncate font-mono text-neutral-500" title={detail}>
        {detail}
      </span>
      {calls.length > 1 && (
        <span className="ml-auto shrink-0 text-neutral-600">+{calls.length - 1}</span>
      )}
    </div>
  );
}

function describeInput(name: string, input: unknown): string {
  if (input == null || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  switch (name) {
    case "bash":
      return `$ ${String(record["command"] ?? "")}`;
    case "read_file":
    case "write_file":
    case "edit_file":
      return String(record["path"] ?? "");
    case "grep":
      return String(record["pattern"] ?? "");
    case "glob":
      return String(record["pattern"] ?? "");
    case "web_fetch":
      return String(record["url"] ?? "");
    default: {
      const compact = JSON.stringify(record);
      return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
    }
  }
}
