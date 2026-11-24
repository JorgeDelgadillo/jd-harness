import type { PermissionMode } from "@jd/contracts";

interface Props {
  permissionMode: PermissionMode;
  onSetPermissionMode: (mode: PermissionMode) => void;
}

export function GeneralSettingsTab({ permissionMode, onSetPermissionMode }: Props) {
  return (
    <div className="h-full overflow-y-auto px-5 py-4">
      <h3 className="text-sm font-medium text-neutral-200">Permissions</h3>
      <p className="mt-1 text-xs text-neutral-500">
        Explicit deny rules always win, regardless of this setting.
      </p>

      <div className="mt-3 flex flex-col gap-2">
        <button
          className={`rounded-lg border px-3 py-2 text-left ${
            permissionMode === "ask"
              ? "border-emerald-800/70 bg-emerald-950/10"
              : "border-neutral-800 bg-neutral-950/40 hover:border-neutral-700"
          }`}
          onClick={() => onSetPermissionMode("ask")}
        >
          <span className="text-sm text-neutral-200">Ask permissions</span>
          <p className="mt-0.5 text-[11px] text-neutral-500">
            Prompt before tools with side effects (bash, writes, edits, web fetches). Read-only
            tools run automatically.
          </p>
        </button>

        <button
          className={`rounded-lg border px-3 py-2 text-left ${
            permissionMode === "auto"
              ? "border-amber-800/70 bg-amber-950/10"
              : "border-neutral-800 bg-neutral-950/40 hover:border-neutral-700"
          }`}
          onClick={() => onSetPermissionMode("auto")}
        >
          <span className="text-sm text-amber-200">Auto-approve</span>
          <p className="mt-0.5 text-[11px] text-neutral-500">
            Run every tool without asking. Convenient for trusted workspaces; any explicit deny rule
            still blocks the call.
          </p>
        </button>
      </div>
    </div>
  );
}
