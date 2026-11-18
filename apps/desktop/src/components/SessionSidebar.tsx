import type { Session } from "@jd/contracts";

interface Props {
  sessions: Session[];
  activeId: string | null;
  onSelect: (session: Session) => void;
  onCreate: () => void;
  onDelete: (session: Session) => void;
}

export function SessionSidebar({ sessions, activeId, onSelect, onCreate, onDelete }: Props) {
  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-neutral-800 bg-neutral-900/40">
      <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
        <span className="text-sm font-semibold tracking-tight">jd-harness</span>
        <button
          className="rounded bg-neutral-800 px-2 py-0.5 text-sm text-neutral-300 hover:bg-neutral-700"
          onClick={onCreate}
          title="New session"
        >
          +
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-2">
        {sessions.map((session) => (
          <div
            key={session.id}
            className={`group flex items-center rounded-md ${
              session.id === activeId ? "bg-neutral-800" : "hover:bg-neutral-800/60"
            }`}
          >
            <button
              className="flex-1 truncate px-3 py-2 text-left text-sm text-neutral-300"
              onClick={() => onSelect(session)}
              title={session.workdir}
            >
              {session.title || "Untitled"}
            </button>
            <button
              className="mr-1 hidden px-2 text-neutral-500 hover:text-red-400 group-hover:block"
              onClick={() => onDelete(session)}
              title="Delete session"
            >
              ✕
            </button>
          </div>
        ))}
        {sessions.length === 0 && (
          <p className="px-3 py-4 text-xs text-neutral-600">No sessions yet.</p>
        )}
      </div>
    </aside>
  );
}
