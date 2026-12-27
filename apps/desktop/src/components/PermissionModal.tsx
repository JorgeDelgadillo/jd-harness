import { isCli } from "../cliAgents";
import type { PermissionRequest, Session } from "@jd/contracts";

interface Props {
  request: PermissionRequest;
  session: Session | null;
  onRespond: (requestId: string, decision: "allow" | "deny", remember: boolean) => void;
}

export function PermissionModal({ request, session, onRespond }: Props) {
  const cli = session && isCli(session.backend);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg rounded-lg border border-neutral-700 bg-neutral-900 p-5 shadow-xl">
        <h2 className="text-sm font-semibold text-neutral-100">Permission required</h2>
        <p className="mt-1 text-sm text-neutral-400">
          The agent wants to run{" "}
          <span className="font-mono text-neutral-200">{request.call.name}</span>.
        </p>
        {session && (
          <p className="mt-1 truncate text-[11px] text-neutral-500">
            Session: <span className="text-neutral-300">{session.title || session.id}</span>
            {session.workdir ? ` · ${session.workdir}` : ""}
          </p>
        )}
        <p className="mt-1 text-[11px] text-neutral-600">
          {cli
            ? "This approval applies to this request only."
            : "You can change the approval mode in the composer."}
        </p>
        <pre className="mt-3 max-h-56 overflow-auto rounded bg-neutral-950 p-3 text-xs text-neutral-300">
          {JSON.stringify(request.call.input, null, 2)}
        </pre>
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="rounded bg-red-900/70 px-3 py-1.5 text-sm text-red-100 hover:bg-red-800"
            onClick={() => onRespond(request.requestId, "deny", false)}
          >
            Deny
          </button>
          {!cli && (
            <button
              className="rounded bg-neutral-700 px-3 py-1.5 text-sm text-neutral-100 hover:bg-neutral-600"
              onClick={() => onRespond(request.requestId, "allow", true)}
            >
              Always allow
            </button>
          )}
          <button
            className="rounded bg-emerald-700 px-3 py-1.5 text-sm text-white hover:bg-emerald-600"
            onClick={() => onRespond(request.requestId, "allow", false)}
          >
            Allow once
          </button>
        </div>
      </div>
    </div>
  );
}
