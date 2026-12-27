import { backendNames } from "../cliAgents";
import { useEffect, useState, type ReactNode } from "react";
import type { Project, Session, SessionSearchHit } from "@jd/contracts";
import { Icon } from "./Icon";
import { ResizeHandle } from "./ResizeHandle";

interface Props {
  projects: Project[];
  activeProjectId: string | null;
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
  onSelectProject: (projectId: string) => void;
  onAddProject: () => void;
  onDeleteProject: (project: Project) => void;
}

export function SessionSidebar({
  projects,
  activeProjectId,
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
  onSelectProject,
  onAddProject,
  onDeleteProject,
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
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? null;
  const visibleSessions = activeProjectId
    ? sessions.filter((session) => session.projectId === activeProjectId)
    : [];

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

      <div className="project-switcher">
        <label>
          <span>Project</span>
          <select
            aria-label="Active project"
            value={activeProjectId ?? ""}
            onChange={(event) => onSelectProject(event.target.value)}
          >
            {!activeProject && <option value="">Select a project</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {projectDisplayName(project)}
              </option>
            ))}
          </select>
        </label>
        <button className="icon-button" onClick={onAddProject} aria-label="Add project">
          <Icon name="plus" />
        </button>
        {activeProject && (
          <button
            className="icon-button project-delete"
            onClick={() => onDeleteProject(activeProject)}
            aria-label={`Delete ${projectDisplayName(activeProject)}`}
          >
            <Icon name="close" />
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
        <button
          className="new-session-button"
          onClick={onCreate}
          aria-label="New session"
          disabled={!activeProject}
          title={activeProject ? "New chat in this project" : "Add a project first"}
        >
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
            {visibleSessions.map((session) => (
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
                    {session.backend !== "native" ? (
                      <span className="backend-tag">{backendNames[session.backend]}</span>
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
            {visibleSessions.length === 0 && (
              <div className="sidebar-empty">
                <p>{activeProject ? "No chats in this project." : "Add a project to start."}</p>
                {activeProject && <button onClick={onCreate}>Create your first chat</button>}
              </div>
            )}
          </>
        )}
      </nav>
      {footer && <div className="sidebar-footer">{footer}</div>}
    </aside>
  );
}

function projectDisplayName(project: Project): string {
  return project.name === project.workdir ? workspaceName(project.workdir) : project.name;
}

function workspaceName(workdir: string): string {
  return workdir.split(/[\\/]/).filter(Boolean).at(-1) ?? workdir;
}
