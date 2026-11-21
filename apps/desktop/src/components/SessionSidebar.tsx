import { useEffect, useState } from "react";
import type { Session, SessionSearchHit } from "@jd/contracts";
import { ResizeHandle } from "./ResizeHandle";

interface Props {
  sessions: Session[];
  activeId: string | null;
  width: number;
  onWidthChange: (width: number) => void;
  onSelect: (session: Session) => void;
  onOpenSessionId: (sessionId: string) => void;
  onSearch: (query: string) => Promise<SessionSearchHit[]>;
  onCreate: () => void;
  onDelete: (session: Session) => void;
}

export function SessionSidebar({
  sessions,
  activeId,
  width,
  onWidthChange,
  onSelect,
  onOpenSessionId,
  onSearch,
  onCreate,
  onDelete,
}: Props) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const term = query.trim();
    if (term.length === 0) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setSearching(true);
      onSearch(term)
        .then((results) => {
          if (!cancelled) setHits(results);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, onSearch]);

  const searchingNow = query.trim().length > 0;

  return (
    <aside
      className="relative flex shrink-0 flex-col border-r border-neutral-800 bg-neutral-900/40"
      style={{ width }}
    >
      <ResizeHandle
        side="left"
        width={width}
        min={180}
        max={420}
        defaultWidth={256}
        onChange={onWidthChange}
      />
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
      <div className="border-b border-neutral-800 px-2 py-2">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search sessions…"
          className="w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-600"
        />
      </div>
      <div className="flex-1 overflow-y-auto p-2">
        {searchingNow ? (
          <>
            {searching && <p className="px-3 py-3 text-xs text-neutral-600">Searching…</p>}
            {!searching && hits.length === 0 && (
              <p className="px-3 py-3 text-xs text-neutral-600">No matches.</p>
            )}
            {hits.map((hit) => (
              <button
                key={hit.messageId}
                className="mb-1 flex w-full flex-col gap-0.5 rounded px-3 py-2 text-left hover:bg-neutral-800/60"
                onClick={() => onOpenSessionId(hit.sessionId)}
                title={hit.snippet}
              >
                <span className="w-full truncate text-xs text-neutral-300">
                  {hit.sessionTitle || "Untitled"}
                </span>
                <span className="line-clamp-2 text-[10px] text-neutral-500">{hit.snippet}</span>
                <span className="text-[9px] uppercase tracking-wide text-neutral-600">
                  {hit.role}
                </span>
              </button>
            ))}
          </>
        ) : (
          <>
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
                  {session.backend === "opencode" && (
                    <span className="mr-1 rounded bg-sky-900/50 px-1 py-0.5 text-[9px] font-medium uppercase text-sky-300">
                      OC
                    </span>
                  )}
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
          </>
        )}
      </div>
    </aside>
  );
}
