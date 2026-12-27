import type { CliBackend, CliStatus } from "@jd/contracts";
import { backendNames, connectionLabel } from "../../cliAgents";

interface Props {
  backend: CliBackend;
  selected: boolean;
  status?: CliStatus | undefined;
  onSelect: () => void;
  onRefresh: () => void;
}

export function CliCard({ backend, selected, status, onSelect, onRefresh }: Props) {
  const name = backendNames[backend];
  const login = {
    codex: "codex login",
    claude: "claude auth login",
    antigravity: "agy login",
  }[backend];
  return (
    <section
      className={`rounded-lg border px-3 py-2 ${selected ? "border-emerald-800/70 bg-emerald-950/10" : "border-neutral-800 bg-neutral-950/40"}`}
      aria-label={name}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="text-left text-sm text-neutral-200 hover:text-white disabled:opacity-60"
          disabled={!status?.available}
          onClick={onSelect}
        >
          {name}
          {selected && (
            <span className="ml-2 text-[10px] uppercase text-emerald-300">
              new sessions default
            </span>
          )}
        </button>
        <button
          type="button"
          className="text-xs text-neutral-400 hover:text-white"
          disabled={!status}
          onClick={onRefresh}
          aria-label={`Refresh ${name}`}
        >
          Refresh
        </button>
      </div>
      <p className="mt-1 text-xs text-neutral-400">
        {connectionLabel(status)}
        {status?.version && ` · ${status.version}`}
      </p>
      {status?.error && <p className="mt-1 text-xs text-amber-300">{status.error}</p>}
      {status?.available && status.authenticated !== true && (
        <p className="mt-1 text-xs text-neutral-400">
          {backend === "antigravity" && (
            <>
              New chats use a separate agy process. Check{" "}
              <code className="select-all text-neutral-100">agy login --status</code> in a new
              terminal.{" "}
            </>
          )}
          Run <code className="select-all text-neutral-100">{login}</code> if needed, then refresh.
        </p>
      )}
      {status?.authenticated && (
        <p className="mt-1 text-xs text-neutral-400">
          {status.models.length > 0 && `${status.models.length} models · `}Uses your CLI account and
          permissions.
        </p>
      )}
      {!selected && status?.available && status.authenticated !== false && (
        <button type="button" className="mt-2 text-xs text-emerald-300" onClick={onSelect}>
          Use {name}
        </button>
      )}
    </section>
  );
}
