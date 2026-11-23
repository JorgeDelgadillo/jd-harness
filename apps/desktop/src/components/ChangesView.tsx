import { useCallback, useEffect, useRef, useState } from "react";
import type { GitDiff, GitFileChange, GitStatus } from "@jd/contracts";
import { coreCall } from "../api";

interface Props {
  sessionId: string | null;
}

interface Selection {
  path: string;
  staged: boolean;
}

export function ChangesView({ sessionId }: Props) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [pollKey, setPollKey] = useState(0);
  const loadedFor = useRef<string | null>(null);

  useEffect(() => {
    setSelected(null);
    setDiff(null);
    setError(null);
    loadedFor.current = null;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setStatus(null);
      return;
    }
    const silent = loadedFor.current === sessionId;
    let cancelled = false;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    void coreCall("git.status", { sessionId })
      .then((result) => {
        if (!cancelled) {
          setStatus(result.status);
          loadedFor.current = sessionId;
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && !silent) setError(String(err));
      })
      .finally(() => {
        if (!cancelled && !silent) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, refreshKey, pollKey]);

  const loadDiff = useCallback(
    async (path: string, staged: boolean, silent = false) => {
      if (!sessionId) return;
      if (!silent) {
        setDiff(null);
        setDiffLoading(true);
        setError(null);
      }
      try {
        const next = await coreCall("git.diff", { sessionId, path, staged });
        setDiff(next);
      } catch (err) {
        if (!silent) setError(String(err));
      } finally {
        if (!silent) setDiffLoading(false);
      }
    },
    [sessionId],
  );

  const openDiff = (path: string, staged: boolean) => {
    setSelected({ path, staged });
    void loadDiff(path, staged);
  };

  useEffect(() => {
    if (!sessionId) return;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      setPollKey((value) => value + 1);
      if (selected) void loadDiff(selected.path, selected.staged, true);
    };
    const timer = window.setInterval(tick, 2_500);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [sessionId, selected, loadDiff]);

  const refresh = () => {
    setRefreshKey((value) => value + 1);
    if (selected) void loadDiff(selected.path, selected.staged, true);
  };

  const staged = status?.files.filter((file) => file.staged) ?? [];
  const unstaged = status?.files.filter((file) => file.unstaged) ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b border-neutral-800/70 px-2 py-1.5 text-[11px]">
        {selected ? (
          <>
            <button
              className="shrink-0 rounded px-1.5 py-0.5 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
              onClick={() => {
                setSelected(null);
                setDiff(null);
              }}
            >
              ← changes
            </button>
            <span className="min-w-0 truncate font-mono text-neutral-400">{selected.path}</span>
            <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] uppercase text-neutral-400">
              {selected.staged ? "staged" : "worktree"}
            </span>
          </>
        ) : (
          <>
            <span className="shrink-0 text-neutral-500">⎇</span>
            <span className="min-w-0 truncate font-mono text-neutral-400">
              {status?.branch ?? "—"}
            </span>
            {status?.isRepo && (
              <span className="shrink-0 text-neutral-600">
                {status.files.length} change{status.files.length === 1 ? "" : "s"}
              </span>
            )}
          </>
        )}
        <button
          className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-300"
          onClick={refresh}
          title="Refresh"
        >
          ↻
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {!sessionId && (
          <p className="px-3 py-4 text-xs text-neutral-600">
            Select a session to see its git changes.
          </p>
        )}

        {sessionId && loading && (
          <p className="px-3 py-4 text-xs text-neutral-600">Loading git status…</p>
        )}

        {sessionId && error && <p className="px-3 py-4 text-[11px] text-red-400">{error}</p>}

        {sessionId && !loading && !error && status && !status.available && (
          <p className="px-3 py-4 text-[11px] text-red-400">
            {status.error ?? "git is not available"}
          </p>
        )}

        {sessionId && !loading && !error && status && status.available && !status.isRepo && (
          <p className="px-3 py-4 text-xs text-neutral-600">
            This workdir is not a git repository.
          </p>
        )}

        {sessionId && !loading && !error && status?.isRepo && selected && (
          <DiffView diff={diff} loading={diffLoading} />
        )}

        {sessionId && !loading && !error && status?.isRepo && !selected && (
          <div className="h-full overflow-y-auto p-2">
            {staged.length === 0 && unstaged.length === 0 && (
              <p className="px-2 py-3 text-xs text-neutral-600">Working tree clean.</p>
            )}
            <ChangeSection
              title="Staged"
              files={staged}
              side="staged"
              onOpen={(path) => openDiff(path, true)}
            />
            <ChangeSection
              title="Changes"
              files={unstaged}
              side="worktree"
              onOpen={(path) => openDiff(path, false)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function ChangeSection({
  title,
  files,
  side,
  onOpen,
}: {
  title: string;
  files: GitFileChange[];
  side: "staged" | "worktree";
  onOpen: (path: string) => void;
}) {
  if (files.length === 0) return null;
  return (
    <div className="mb-2">
      <p className="px-2 py-1 text-[10px] uppercase tracking-wide text-neutral-600">
        {title} ({files.length})
      </p>
      {files.map((file) => {
        const code = side === "staged" ? file.indexStatus : file.worktreeStatus;
        return (
          <button
            key={`${side}:${file.path}`}
            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-neutral-800/60"
            onClick={() => onOpen(file.path)}
            title={file.path}
          >
            <StatusBadge code={code} untracked={file.untracked} />
            <span className="min-w-0 flex-1 truncate font-mono text-neutral-400">{file.path}</span>
          </button>
        );
      })}
    </div>
  );
}

function StatusBadge({ code, untracked }: { code: string; untracked: boolean }) {
  const label = untracked ? "U" : code === " " ? "M" : code;
  const style =
    label === "A" || label === "U"
      ? "bg-emerald-900/50 text-emerald-300"
      : label === "D"
        ? "bg-red-900/50 text-red-300"
        : label === "R"
          ? "bg-sky-900/50 text-sky-300"
          : "bg-amber-900/50 text-amber-300";
  return (
    <span
      className={`w-4 shrink-0 rounded text-center text-[10px] font-medium ${style}`}
      title={untracked ? "untracked" : code}
    >
      {label}
    </span>
  );
}

function DiffView({ diff, loading }: { diff: GitDiff | null; loading: boolean }) {
  if (loading) {
    return <p className="px-3 py-4 text-xs text-neutral-600">Loading diff…</p>;
  }
  if (!diff || diff.diff.length === 0) {
    return (
      <p className="px-3 py-4 text-xs text-neutral-600">
        No diff available (binary, unchanged, or empty file).
      </p>
    );
  }

  const lines = diff.diff.split("\n");
  return (
    <div className="h-full overflow-auto">
      {diff.truncated && (
        <p className="sticky top-0 bg-amber-950/70 px-3 py-1 text-[10px] text-amber-200">
          Diff truncated to 1 MB.
        </p>
      )}
      <pre className="m-0 min-w-max p-2 text-[11px] leading-relaxed">
        {lines.map((line, index) => (
          <div key={index} className={diffLineClass(line)}>
            {line.length > 0 ? line : " "}
          </div>
        ))}
      </pre>
    </div>
  );
}

function diffLineClass(line: string): string {
  if (line.startsWith("@@")) return "text-sky-400";
  if (line.startsWith("+++") || line.startsWith("---")) return "text-neutral-500";
  if (line.startsWith("diff ") || line.startsWith("index ")) return "text-neutral-600";
  if (line.startsWith("+")) return "text-emerald-400";
  if (line.startsWith("-")) return "text-red-400";
  return "text-neutral-400";
}
