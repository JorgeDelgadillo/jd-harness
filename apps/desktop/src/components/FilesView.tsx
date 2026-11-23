import { useEffect, useMemo, useState } from "react";
import type { FileContent, FileEntry } from "@jd/contracts";
import hljs from "highlight.js/lib/common";
import { coreCall } from "../api";

interface Props {
  sessionId: string | null;
  workdir: string | null;
  openRequest: { path: string; id: number } | null;
}

export function FilesView({ sessionId, workdir, openRequest }: Props) {
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [selected, setSelected] = useState<FileContent | null>(null);
  const [loading, setLoading] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    setPath("");
    setSelected(null);
    setError(null);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void coreCall("files.list", { sessionId, ...(path.length > 0 ? { path } : {}) })
      .then((result) => {
        if (!cancelled) setEntries(result.entries);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, path, refreshKey]);

  const readPath = async (target: string) => {
    if (!sessionId) return;
    setReading(true);
    setError(null);
    try {
      setSelected(await coreCall("files.read", { sessionId, path: target }));
    } catch (err) {
      setError(String(err));
    } finally {
      setReading(false);
    }
  };

  useEffect(() => {
    if (!sessionId || !openRequest) return;
    void readPath(openRequest.path);
  }, [sessionId, openRequest?.id]);

  const refresh = () => {
    if (selected) void readPath(selected.path);
    else setRefreshKey((value) => value + 1);
  };

  const segments = path.split("/").filter((segment) => segment.length > 0);
  const rootName = workdir ? (workdir.split("/").filter(Boolean).at(-1) ?? "root") : "root";

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-w-0 items-center gap-1 border-b border-neutral-800/70 px-2 py-1.5 text-[11px]">
        {selected ? (
          <>
            <button
              className="shrink-0 rounded px-1.5 py-0.5 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
              onClick={() => setSelected(null)}
            >
              ← files
            </button>
            <span className="min-w-0 truncate font-mono text-neutral-500">{selected.path}</span>
          </>
        ) : (
          <>
            <button
              className="shrink-0 rounded px-1.5 py-0.5 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
              onClick={() => setPath("")}
              title="Workdir root"
            >
              {rootName}
            </button>
            {segments.map((segment, index) => {
              const target = segments.slice(0, index + 1).join("/");
              return (
                <span key={target} className="flex min-w-0 items-center gap-1">
                  <span className="text-neutral-700">/</span>
                  <button
                    className="max-w-[10rem] truncate rounded px-1 py-0.5 text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200"
                    onClick={() => setPath(target)}
                  >
                    {segment}
                  </button>
                </span>
              );
            })}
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
            Select a session to browse its workdir.
          </p>
        )}

        {sessionId && selected && <CodeView content={selected} reading={reading} />}

        {sessionId && !selected && (
          <div className="h-full overflow-y-auto p-2">
            {loading && <p className="px-2 py-3 text-xs text-neutral-600">Loading…</p>}
            {error && <p className="px-2 py-3 text-[11px] text-red-400">{error}</p>}
            {!loading && !error && path.length > 0 && (
              <button
                className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs text-neutral-500 hover:bg-neutral-800/60 hover:text-neutral-300"
                onClick={() => setPath(segments.slice(0, -1).join("/"))}
              >
                <span className="w-4 text-center text-neutral-600">..</span>
                <span>parent directory</span>
              </button>
            )}
            {!loading &&
              !error &&
              entries.map((entry) => (
                <button
                  key={entry.path}
                  className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-neutral-800/60"
                  onClick={() => {
                    if (entry.type === "directory") {
                      setSelected(null);
                      setPath(entry.path);
                    } else {
                      void readPath(entry.path);
                    }
                  }}
                >
                  <span
                    className={`w-4 shrink-0 text-center text-[10px] ${
                      entry.type === "directory" ? "text-amber-400/80" : "text-neutral-600"
                    }`}
                  >
                    {entry.type === "directory" ? "▸" : "·"}
                  </span>
                  <span
                    className={`min-w-0 flex-1 truncate ${
                      entry.type === "directory" ? "text-neutral-300" : "text-neutral-400"
                    }`}
                  >
                    {entry.name}
                    {entry.type === "directory" ? "/" : ""}
                  </span>
                  {entry.type === "file" && entry.size !== null && (
                    <span className="shrink-0 text-[10px] text-neutral-600">
                      {formatSize(entry.size)}
                    </span>
                  )}
                </button>
              ))}
            {!loading && !error && entries.length === 0 && (
              <p className="px-2 py-3 text-xs text-neutral-600">Empty directory.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CodeView({ content, reading }: { content: FileContent; reading: boolean }) {
  const highlighted = useMemo(() => {
    if (content.binary || content.content.length === 0) return "";
    if (content.content.length > 120_000) return escapeHtml(content.content);
    try {
      return hljs.highlightAuto(content.content).value;
    } catch {
      return escapeHtml(content.content);
    }
  }, [content]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-neutral-800/70 px-3 py-1.5 text-[10px] text-neutral-500">
        {content.truncated && <span className="shrink-0 text-amber-400/80">first 256 KB</span>}
        {content.binary && <span className="shrink-0 text-amber-400/80">binary</span>}
        {reading && <span className="shrink-0">reading…</span>}
      </div>
      {content.binary ? (
        <p className="px-3 py-4 text-xs text-neutral-600">Binary file — preview not available.</p>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <pre className="m-0 p-3 text-[11px] leading-relaxed">
            <code
              className="hljs bg-transparent p-0"
              dangerouslySetInnerHTML={{ __html: highlighted }}
            />
          </pre>
        </div>
      )}
    </div>
  );
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
