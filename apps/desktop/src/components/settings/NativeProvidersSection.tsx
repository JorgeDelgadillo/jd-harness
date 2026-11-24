import { useEffect, useState } from "react";
import type { AgentBackend } from "@jd/contracts";
import { shell } from "../../api";
import { PROVIDERS, type ProviderOption } from "../../providers";

interface Props {
  provider: string;
  agentBackend: AgentBackend;
  message: string | null;
  error: string | null;
  onSelectProvider: (provider: string) => void;
  onKeySaved: (provider: string) => void;
  onKeyRemoved: (provider: string) => void;
  onMessage: (message: string | null) => void;
  onError: (error: string | null) => void;
}

export function NativeProvidersSection({
  provider,
  agentBackend,
  message,
  error,
  onSelectProvider,
  onKeySaved,
  onKeyRemoved,
  onMessage,
  onError,
}: Props) {
  const [keyExists, setKeyExists] = useState<Record<string, boolean | null>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next: Record<string, boolean | null> = {};
      for (const candidate of PROVIDERS) {
        if (!candidate.secretKey) {
          next[candidate.id] = null;
          continue;
        }
        next[candidate.id] = await shell.secretExists(candidate.secretKey).catch(() => null);
      }
      if (!cancelled) setKeyExists(next);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const startEditing = (candidate: ProviderOption) => {
    setEditing(candidate.id);
    setDraft("");
    onMessage(null);
    onError(null);
  };

  const saveKey = async (candidate: ProviderOption) => {
    if (!candidate.secretKey || draft.trim().length === 0) return;
    setSaving(candidate.id);
    onError(null);
    onMessage(null);
    try {
      await shell.setSecret(candidate.secretKey, draft.trim());
      setKeyExists((current) => ({ ...current, [candidate.id]: true }));
      setEditing(null);
      setDraft("");
      onMessage(`${candidate.name} key saved to the OS keychain.`);
      onKeySaved(candidate.id);
    } catch (err) {
      onError(String(err));
    } finally {
      setSaving(null);
    }
  };

  const removeKey = async (candidate: ProviderOption) => {
    if (!candidate.secretKey) return;
    onError(null);
    onMessage(null);
    try {
      await shell.deleteSecret(candidate.secretKey);
      setKeyExists((current) => ({ ...current, [candidate.id]: false }));
      setEditing(null);
      setDraft("");
      onMessage(`${candidate.name} key removed from the keychain.`);
      onKeyRemoved(candidate.id);
    } catch (err) {
      onError(String(err));
    }
  };

  return (
    <>
      <p className="mt-5 text-[10px] uppercase tracking-wide text-neutral-600">Native providers</p>
      <p className="mt-1 text-xs text-neutral-500">
        Only used when the active agent is Native. API keys live in the OS keychain — never in
        config.json or the database.
      </p>

      {message && <p className="mt-2 text-[11px] text-emerald-400">{message}</p>}
      {error && <p className="mt-2 text-[11px] text-red-400">{error}</p>}

      <div className="mt-3 flex flex-col gap-2">
        {PROVIDERS.map((candidate) => {
          const active = candidate.id === provider;
          const activeNative = active && agentBackend === "native";
          const exists = keyExists[candidate.id];
          const status = !candidate.secretKey
            ? "no key needed"
            : exists === null
              ? "checking…"
              : exists
                ? "key saved"
                : "no key";
          return (
            <div
              key={candidate.id}
              className={`rounded-lg border px-3 py-2.5 ${
                activeNative
                  ? "border-emerald-800/70 bg-emerald-950/10"
                  : "border-neutral-800 bg-neutral-950/40"
              }`}
            >
              <div className="flex items-center gap-2">
                <span className="text-sm text-neutral-200">{candidate.name}</span>
                {activeNative && (
                  <span className="rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] uppercase text-emerald-300">
                    native selected
                  </span>
                )}
                <span
                  className={`ml-auto text-[11px] ${
                    exists ? "text-emerald-400/80" : "text-neutral-500"
                  }`}
                >
                  {status}
                </span>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-2">
                {!activeNative && (
                  <button
                    className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                    onClick={() => onSelectProvider(candidate.id)}
                  >
                    {active ? "Use Native" : "Use"}
                  </button>
                )}

                {candidate.secretKey &&
                  (editing === candidate.id ? (
                    <>
                      <input
                        type="password"
                        autoFocus
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void saveKey(candidate);
                        }}
                        placeholder="API key"
                        className="min-w-[16rem] flex-1 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-200 outline-none focus:border-neutral-500"
                      />
                      <button
                        disabled={saving === candidate.id || draft.trim().length === 0}
                        className="rounded bg-emerald-700 px-2 py-0.5 text-[11px] text-white hover:bg-emerald-600 disabled:opacity-40"
                        onClick={() => void saveKey(candidate)}
                      >
                        {saving === candidate.id ? "Saving…" : "Save"}
                      </button>
                      <button
                        className="rounded px-2 py-0.5 text-[11px] text-neutral-500 hover:text-neutral-300"
                        onClick={() => setEditing(null)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                      onClick={() => startEditing(candidate)}
                    >
                      {exists ? "Replace key" : "Add key"}
                    </button>
                  ))}

                {candidate.secretKey && exists && (
                  <button
                    className="rounded px-2 py-0.5 text-[11px] text-red-400/80 hover:bg-red-900/30 hover:text-red-300"
                    onClick={() => void removeKey(candidate)}
                  >
                    Remove
                  </button>
                )}
              </div>

              {activeNative && (
                <p className="mt-1 text-[11px] text-neutral-500">
                  Model selection is in the bottom bar.
                </p>
              )}

              {candidate.id === "ollama" && (
                <p className="mt-1 text-[11px] text-neutral-500">
                  Local inference at OLLAMA_BASE_URL; no key required.
                </p>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3 rounded border border-amber-900/40 bg-amber-950/20 px-3 py-2 text-[11px] leading-relaxed text-amber-200/80">
        <strong>Subscriptions:</strong> Anthropic does not allow third-party apps to reuse Claude
        Pro/Max login tokens, and ChatGPT subscription auth is tied to Codex. Use an
        Anthropic/OpenAI API key, OpenRouter, or a local model here. Running the official Claude
        Code or Codex CLI is the permitted subscription route.
      </div>
    </>
  );
}
