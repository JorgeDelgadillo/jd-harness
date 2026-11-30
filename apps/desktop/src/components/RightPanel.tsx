import { useEffect, useState, type ReactNode } from "react";
import { ResizeHandle } from "./ResizeHandle";
import { FilesView } from "./FilesView";
import { ChangesView } from "./ChangesView";
import { Icon } from "./Icon";

export type RightPanelTab = "files" | "changes" | "btw";

interface Props {
  sessionId: string | null;
  workdir: string | null;
  width: number;
  fileRequest: { path: string; id: number } | null;
  btwRequest?: { id: number } | null;
  btwContent?: ReactNode;
  onWidthChange: (width: number) => void;
  onClose: () => void;
}

const BASE_TABS: Array<{ id: RightPanelTab; label: string }> = [
  { id: "files", label: "Files" },
  { id: "changes", label: "Changes" },
];

export function RightPanel({
  sessionId,
  workdir,
  width,
  fileRequest,
  btwRequest,
  btwContent,
  onWidthChange,
  onClose,
}: Props) {
  const showBtw = btwContent !== undefined && btwContent !== null;
  const [tab, setTab] = useState<RightPanelTab>(() => readTab(showBtw));
  const tabs = showBtw ? [...BASE_TABS, { id: "btw" as const, label: "BTW" }] : BASE_TABS;

  useEffect(() => {
    try {
      localStorage.setItem("jd.rightPanelTab", tab);
    } catch {
      // localStorage may be unavailable
    }
  }, [tab]);

  useEffect(() => {
    if (!showBtw && tab === "btw") setTab("files");
  }, [showBtw, tab]);

  useEffect(() => {
    if (fileRequest) setTab("files");
  }, [fileRequest]);

  useEffect(() => {
    if (btwRequest && showBtw) setTab("btw");
  }, [btwRequest, showBtw]);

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
        {tabs.map((entry) => (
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
        {showBtw && (
          <div style={{ display: tab === "btw" ? "contents" : "none" }}>{btwContent}</div>
        )}
        {tab === "changes" ? (
          <ChangesView sessionId={sessionId} />
        ) : tab === "files" ? (
          <FilesView sessionId={sessionId} workdir={workdir} openRequest={fileRequest} />
        ) : null}
      </div>
    </aside>
  );
}

function readTab(allowBtw: boolean): RightPanelTab {
  try {
    const stored = localStorage.getItem("jd.rightPanelTab");
    if (stored === "changes") return "changes";
    if (stored === "btw" && allowBtw) return "btw";
    return "files";
  } catch {
    return "files";
  }
}
