import { useEffect, useState, type ReactNode } from "react";
import type { Session, SessionSearchHit } from "@jd/contracts";
import { Icon } from "./Icon";
import { ResizeHandle } from "./ResizeHandle";

interface Props {
  sessions: Session[];
  activeId: string | null;
  width: number;
  footer?: ReactNode;
  onWidthChange: (width: number) => void;
  onCollapse?: () => void;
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
  footer,
  onWidthChange,
  onCollapse,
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
    <aside className="session-sidebar" aria-label="Sessions" style={{ width }}>
      <ResizeHandle
        side="left"
        width={width}
        min={220}
        max={380}
        defaultWidth={264}
        onChange={onWidthChange}
      />
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          jd
        </span>
        <div>
          <strong>jd-harness</strong>
          <span>Personal agent workspace</span>
        </div>
        {onCollapse && (
          <button className="icon-button" onClick={onCollapse} aria-label="Collapse sidebar">
            <Icon name="panel" />
          </button>
        )}
      </div>

      <div className="sidebar-tools">
        <label className="sidebar-search">
          <Icon name="search" />
          <input
            aria-label="Search sessions"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search sessions"
          />
        </label>
        <button className="new-session-button" onClick={onCreate} aria-label="New session">
          <Icon name="plus" />
        </button>
      </div>

      <div className="sidebar-section-label">Recent sessions</div>
      <nav className="session-list" aria-label="Recent sessions">
        {searchingNow ? (
          <>
            {searching && <p className="sidebar-empty">Searching…</p>}
            {!searching && hits.length === 0 && <p className="sidebar-empty">No matches.</p>}
            {hits.map((hit) => (
              <button
                key={hit.messageId}
                className="search-hit"
                onClick={() => onOpenSessionId(hit.sessionId)}
                title={hit.snippet}
              >
                <span className="search-hit-title">{hit.sessionTitle || "Untitled"}</span>
                <span className="search-hit-snippet">{hit.snippet}</span>
                <span className="search-hit-role">{hit.role}</span>
              </button>
            ))}
          </>
        ) : (
          <>
            {sessions.map((session) => (
              <div
                key={session.id}
                className={`session-row ${session.id === activeId ? "active" : ""}`}
              >
                <button
                  className="session-select"
                  onClick={() => onSelect(session)}
                  title={session.workdir}
                  aria-label={session.title || "Untitled"}
                  aria-current={session.id === activeId ? "page" : undefined}
                >
                  <span className="session-title-line">
                    <span className={`session-dot ${session.id === activeId ? "active" : ""}`} />
                    <span className="session-title">{session.title || "Untitled"}</span>
                  </span>
                  <span className="session-meta">
                    {session.backend === "opencode" ? (
                      <span className="backend-tag">OpenCode</span>
                    ) : (
                      <span>Native</span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="session-workspace">{workspaceName(session.workdir)}</span>
                  </span>
                </button>
                <button
                  className="session-delete"
                  onClick={() => onDelete(session)}
                  aria-label={`Delete ${session.title || "Untitled"}`}
                >
                  <Icon name="close" />
                </button>
              </div>
            ))}
            {sessions.length === 0 && (
              <div className="sidebar-empty">
                <p>No sessions yet.</p>
                <button onClick={onCreate}>Create your first session</button>
              </div>
            )}
          </>
        )}
      </nav>
      {footer && <div className="sidebar-footer">{footer}</div>}
    </aside>
  );
}

function workspaceName(workdir: string): string {
  return workdir.split(/[\\/]/).filter(Boolean).at(-1) ?? workdir;
}
