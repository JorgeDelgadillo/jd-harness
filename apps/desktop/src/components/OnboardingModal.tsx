import { useState } from "react";
import { shell } from "../api";

interface Props {
  secretKey: string;
  provider: string;
  onSaved: () => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  google: "Google Gemini",
};

const PLACEHOLDERS: Record<string, string> = {
  anthropic: "sk-ant-…",
  openrouter: "sk-or-v1-…",
  openai: "sk-…",
  google: "AIza…",
};

export function OnboardingModal({ secretKey, provider, onSaved }: Props) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = PROVIDER_LABELS[provider] ?? "provider";

  const save = async () => {
    const trimmed = value.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    try {
      await shell.setSecret(secretKey, trimmed);
      onSaved();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-md rounded-lg border border-neutral-700 bg-neutral-900 p-5 shadow-xl">
        <h2 className="text-sm font-semibold text-neutral-100">Add your {label} API key</h2>
        <p className="mt-1 text-xs text-neutral-400">
          Stored only in your OS keychain — never on disk, never in the repo. If a message
          already failed, send it again after saving.
        </p>
        <input
          type="password"
          autoFocus
          value={value}
          placeholder={PLACEHOLDERS[provider] ?? "API key"}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
          className="mt-3 w-full rounded border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-500"
        />
        {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button
            disabled={saving || value.trim().length === 0}
            className="rounded bg-emerald-700 px-3 py-1.5 text-sm text-white hover:bg-emerald-600 disabled:opacity-40"
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save to keychain"}
          </button>
        </div>
      </div>
    </div>
  );
}
