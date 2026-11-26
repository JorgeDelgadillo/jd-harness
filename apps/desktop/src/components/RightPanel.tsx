import { useEffect, useState } from "react";
import { ResizeHandle } from "./ResizeHandle";
import { FilesView } from "./FilesView";
import { ChangesView } from "./ChangesView";
import { Icon } from "./Icon";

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
    <aside className="workspace-panel" aria-label="Workspace context" style={{ width }}>
      <ResizeHandle
        side="right"
        width={width}
        min={300}
        max={720}
        defaultWidth={340}
        onChange={onWidthChange}
      />
      <div className="workspace-panel-header">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            className={`workspace-tab ${tab === entry.id ? "active" : ""}`}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
          </button>
        ))}
        <button
          className="icon-button workspace-panel-close"
          onClick={onClose}
          aria-label="Close workspace panel"
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="workspace-panel-body">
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
