import { isCli, defaultModel, backendNames, connectionLabel } from "../cliAgents";
import { useLayoutEffect, useRef, useState } from "react";
import type {
  AgentBackend,
  CliStatus,
  ModelInfo,
  PermissionMode,
  SessionExportFormat,
  SkillInfo,
} from "@jd/contracts";
import { Icon } from "./Icon";
import { ModelPicker } from "./ModelPicker";

interface Props {
  turnActive: boolean;
  provider: string;
  model: string;
  models: ModelInfo[];
  activeBackend: AgentBackend;
  cliStatus?: CliStatus | undefined;
  cliModel?: string | undefined;
  onSelectCliModel?: (model: string) => void;
  onOpenConnections?: () => void;
  opencodeModel: string;
  opencodeModels: ModelInfo[];
  permissionMode: PermissionMode;
  skills?: SkillInfo[];
  activeSkillIds?: string[];
  onToggleSkill?: (skillId: string, active: boolean) => Promise<void> | void;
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
  cliStatus,
  cliModel,
  onSelectCliModel,
  onOpenConnections,
  opencodeModel,
  opencodeModels,
  permissionMode,
  skills = [],
  activeSkillIds = [],
  onToggleSkill,
  onSend,
  onAbort,
  onSelectModel,
  onSelectOpenCodeModel,
  onTogglePermission,
  onExport,
}: Props) {
  const [text, setText] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [updatingSkills, setUpdatingSkills] = useState<ReadonlySet<string>>(() => new Set());
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const toggleSkill = async (skillId: string, active: boolean) => {
    if (!onToggleSkill || updatingSkills.has(skillId)) return;
    setUpdatingSkills((current) => new Set(current).add(skillId));
    try {
      await onToggleSkill(skillId, active);
    } finally {
      setUpdatingSkills((current) => {
        const next = new Set(current);
        next.delete(skillId);
        return next;
      });
    }
  };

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

  const cli = isCli(activeBackend);
  const blocked = cli && (!cliStatus?.available || cliStatus.authenticated === false);
  const submit = () => {
    const value = text.trim();
    if (!value || turnActive || blocked) return;
    onSend(value);
    setText("");
    textareaRef.current?.focus();
  };

  return (
    <div className="composer-region">
      {blocked && (
        <button type="button" className="mb-2 text-xs text-amber-300" onClick={onOpenConnections}>
          {backendNames[activeBackend]} · {connectionLabel(cliStatus)} · Open connections
        </button>
      )}
      <form
        className="thread-composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setExportOpen(false);
            setSkillsOpen(false);
          }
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
          {cli ? (
            <span
              className="composer-control"
              title="The CLI controls permissions and sends approval requests here."
            >
              CLI permissions
            </span>
          ) : (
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
          )}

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

          {activeBackend === "native" && skills.length > 0 && onToggleSkill && (
            <div className="export-control">
              <button
                type="button"
                className="composer-control"
                onClick={() => setSkillsOpen((value) => !value)}
                aria-expanded={skillsOpen}
              >
                {activeSkillIds.length > 0 ? `Skills (${activeSkillIds.length})` : "Skills"}
              </button>
              {skillsOpen && (
                <>
                  <div className="menu-scrim" onClick={() => setSkillsOpen(false)} />
                  <div className="export-menu" role="group" aria-label="Workspace skills">
                    {skills.map((skill) => {
                      const active = activeSkillIds.includes(skill.id);
                      return (
                        <label
                          key={skill.id}
                          className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs text-neutral-200 hover:bg-neutral-800"
                          title={skill.description || skill.path}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            disabled={updatingSkills.has(skill.id)}
                            onChange={(event) => void toggleSkill(skill.id, event.target.checked)}
                          />
                          <span>{skill.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          <div className="composer-model">
            {activeBackend === "native" ? (
              <ModelPicker
                provider={provider}
                model={model}
                models={models}
                onSelect={onSelectModel}
                placement="up"
              />
            ) : cli ? (
              <ModelPicker
                key={activeBackend}
                provider={backendNames[activeBackend]}
                model={cliModel ?? "default"}
                models={[defaultModel, ...(cliStatus?.models ?? [])]}
                onSelect={(model) => onSelectCliModel?.(model)}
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
              disabled={blocked || text.trim().length === 0}
            >
              <Icon name="arrow-up" />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
