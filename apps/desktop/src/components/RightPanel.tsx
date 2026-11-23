import { useEffect, useState } from "react";
import { ResizeHandle } from "./ResizeHandle";
import { FilesView } from "./FilesView";
import { ChangesView } from "./ChangesView";

export type RightPanelTab = "files" | "changes";

interface Props {
  sessionId: string | null;
  workdir: string | null;
  width: number;
  fileRequest: { path: string; id: number } | null;
  onWidthChange: (width: number) => void;
  onClose: () => void;
}

const TABS: Array<{ id: RightPanelTab; label: string }> = [
  { id: "files", label: "Files" },
  { id: "changes", label: "Changes" },
];

export function RightPanel({
  sessionId,
  workdir,
  width,
  fileRequest,
  onWidthChange,
  onClose,
}: Props) {
  const [tab, setTab] = useState<RightPanelTab>(() => readTab());

  useEffect(() => {
    try {
      localStorage.setItem("jd.rightPanelTab", tab);
    } catch {
      // localStorage may be unavailable
    }
  }, [tab]);

  useEffect(() => {
    if (fileRequest) setTab("files");
  }, [fileRequest]);

  return (
    <aside
      className="relative flex shrink-0 flex-col border-l border-neutral-800 bg-neutral-900/40"
      style={{ width }}
    >
      <ResizeHandle
        side="right"
        width={width}
        min={280}
        max={900}
        defaultWidth={420}
        onChange={onWidthChange}
      />
      <div className="flex items-center gap-1 border-b border-neutral-800 px-2 py-1.5">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            className={`rounded px-2 py-0.5 text-[11px] ${
              tab === entry.id
                ? "bg-neutral-800 text-neutral-100"
                : "text-neutral-500 hover:bg-neutral-800/60 hover:text-neutral-300"
            }`}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
        <button
          className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-neutral-500 hover:bg-neutral-800 hover:text-neutral-300"
          onClick={onClose}
          title="Close panel"
        >
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === "files" ? (
          <FilesView sessionId={sessionId} workdir={workdir} openRequest={fileRequest} />
        ) : (
          <ChangesView sessionId={sessionId} />
        )}
      </div>
    </aside>
  );
}

function readTab(): RightPanelTab {
  try {
    return localStorage.getItem("jd.rightPanelTab") === "changes" ? "changes" : "files";
  } catch {
    return "files";
  }
}
