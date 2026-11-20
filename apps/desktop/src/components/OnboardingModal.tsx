import { useEffect, useState } from "react";
import { PROVIDERS } from "@jd/contracts";
import { shell } from "../api";

interface Props {
  secretKey: string;
  provider: string;
  onSaved: () => void;
  onProviderChange: (provider: string) => void;
  onSkip: () => void;
}

const PLACEHOLDERS: Record<string, string> = {
  anthropic: "sk-ant-…",
  openrouter: "sk-or-v1-…",
  openai: "sk-…",
  google: "AIza…",
};

export function OnboardingModal({
  secretKey,
  provider,
  onSaved,
  onProviderChange,
  onSkip,
}: Props) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = PROVIDERS.find((candidate) => candidate.id === provider)?.name ?? provider;

  // Switching provider changes the keychain entry; never carry a typed
  // key from one provider over to another.
  useEffect(() => {
    setValue("");
    setError(null);
  }, [secretKey]);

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

        <label className="mt-3 block text-[11px] uppercase tracking-wide text-neutral-500">
          Provider
        </label>
        <select
          value={provider}
          onChange={(event) => onProviderChange(event.target.value)}
          className="mt-1 w-full rounded border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-200 outline-none focus:border-neutral-500"
        >
          {PROVIDERS.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
              {candidate.requiresApiKey ? "" : " — no key needed"}
            </option>
          ))}
        </select>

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
            className="rounded px-3 py-1.5 text-sm text-neutral-500 hover:bg-neutral-800 hover:text-neutral-300"
            onClick={onSkip}
          >
            Not now
          </button>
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
