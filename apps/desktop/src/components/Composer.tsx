import { useLayoutEffect, useRef, useState } from "react";
import type { AgentBackend, ModelInfo, PermissionMode, SessionExportFormat } from "@jd/contracts";
import { Icon } from "./Icon";
import { ModelPicker } from "./ModelPicker";

interface Props {
  turnActive: boolean;
  provider: string;
  model: string;
  models: ModelInfo[];
  activeBackend: AgentBackend;
  opencodeModel: string;
  opencodeModels: ModelInfo[];
  permissionMode: PermissionMode;
  onSend: (content: string) => void;
  onAbort: () => void;
  onSelectModel: (model: string) => void;
  onSelectOpenCodeModel: (model: string) => void;
  onTogglePermission: () => void;
  onExport: (format: SessionExportFormat) => void;
}

export function Composer({
  turnActive,
  provider,
  model,
  models,
  activeBackend,
  opencodeModel,
  opencodeModels,
  permissionMode,
  onSend,
  onAbort,
  onSelectModel,
  onSelectOpenCodeModel,
  onTogglePermission,
  onExport,
}: Props) {
  const [text, setText] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const fit = () => {
      textarea.style.height = "auto";
      const max = Math.min(window.innerHeight * 0.5, 480);
      textarea.style.height = `${Math.min(textarea.scrollHeight, max)}px`;
      textarea.style.overflowY = textarea.scrollHeight > max ? "auto" : "hidden";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [text]);

  const submit = () => {
    const value = text.trim();
    if (!value || turnActive) return;
    onSend(value);
    setText("");
    textareaRef.current?.focus();
  };

  return (
    <div className="composer-region">
      <form
        className="thread-composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setExportOpen(false);
        }}
      >
        <textarea
          ref={textareaRef}
          aria-label="Message"
          rows={1}
          value={text}
          disabled={turnActive}
          placeholder={turnActive ? "Working — abort or wait…" : "Ask jd-harness to continue…"}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="composer-toolbar">
          <button
            type="button"
            className={`composer-control ${permissionMode === "auto" ? "warning" : ""}`}
            onClick={onTogglePermission}
            title={
              permissionMode === "auto"
                ? "Auto-approve is ON: tools run without asking (explicit deny rules still apply)"
                : "Ask before tools with side effects. Click to auto-approve."
            }
          >
            {permissionMode === "auto" ? "Auto-approve: ON" : "Ask permissions"}
          </button>

          <div className="export-control">
            <button
              type="button"
              className="composer-control"
              onClick={() => setExportOpen((value) => !value)}
              aria-expanded={exportOpen}
            >
              Export session
            </button>
            {exportOpen && (
              <>
                <div className="menu-scrim" onClick={() => setExportOpen(false)} />
                <div className="export-menu" role="menu" aria-label="Export session">
                  <button
                    type="button"
                    onClick={() => {
                      setExportOpen(false);
                      onExport("markdown");
                    }}
                  >
                    Export Markdown
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setExportOpen(false);
                      onExport("json");
                    }}
                  >
                    Export JSON
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="composer-model">
            {activeBackend === "native" ? (
              <ModelPicker
                provider={provider}
                model={model}
                models={models}
                onSelect={onSelectModel}
                placement="up"
              />
            ) : (
              <ModelPicker
                provider="opencode"
                model={opencodeModel}
                models={opencodeModels}
                onSelect={onSelectOpenCodeModel}
                placement="up"
              />
            )}
          </div>

          {turnActive ? (
            <button type="button" className="abort-button" onClick={onAbort}>
              Abort
            </button>
          ) : (
            <button
              type="submit"
              className="send-button"
              aria-label="Send message"
              disabled={text.trim().length === 0}
            >
              <Icon name="arrow-up" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
