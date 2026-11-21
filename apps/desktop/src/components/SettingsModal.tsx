import { useEffect, useRef, useState } from "react";
import type {
  AgentBackend,
  McpServerConfig,
  McpServerStatus,
  OpenCodeLoginAttempt,
  OpenCodeLoginState,
  OpenCodeStatus,
  PermissionMode,
} from "@jd/contracts";
import { coreCall, shell } from "../api";
import { PROVIDERS, type ProviderOption } from "../providers";
import { McpPanel } from "./McpPanel";

export type SettingsTab = "connections" | "mcp" | "general";

interface Props {
  initialTab: SettingsTab;
  provider: string;
  permissionMode: PermissionMode;
  agentBackend: AgentBackend;
  opencodeModel: string;
  opencodeStatus: OpenCodeStatus | null;
  servers: McpServerStatus[];
  onSelectProvider: (provider: string) => void;
  onSetPermissionMode: (mode: PermissionMode) => void;
  onSelectBackend: (backend: AgentBackend) => void;
  onRefreshOpenCode: () => void;
  onAddServer: (name: string, config: McpServerConfig) => void;
  onRemoveServer: (name: string) => void;
  onRestartServer: (name: string) => void;
  onAuthorizeServer: (name: string) => void;
  onKeySaved: (provider: string) => void;
  onKeyRemoved: (provider: string) => void;
  onClose: () => void;
}

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: "connections", label: "Connections" },
  { id: "mcp", label: "MCP servers" },
  { id: "general", label: "General" },
];

export function SettingsModal({
  initialTab,
  provider,
  permissionMode,
  agentBackend,
  opencodeModel,
  opencodeStatus,
  servers,
  onSelectProvider,
  onSetPermissionMode,
  onSelectBackend,
  onRefreshOpenCode,
  onAddServer,
  onRemoveServer,
  onRestartServer,
  onAuthorizeServer,
  onKeySaved,
  onKeyRemoved,
  onClose,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [keyExists, setKeyExists] = useState<Record<string, boolean | null>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<OpenCodeLoginAttempt | null>(null);
  const [loginState, setLoginState] = useState<OpenCodeLoginState | null>(null);
  const [loginCode, setLoginCode] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [accountBusy, setAccountBusy] = useState<string | null>(null);
  const refreshRef = useRef(onRefreshOpenCode);
  refreshRef.current = onRefreshOpenCode;

  useEffect(() => {
    if (!login || loginState?.status !== "pending") return;
    let cancelled = false;
    const timer = setInterval(() => {
      void coreCall("opencode.login.status", { attemptId: login.attemptId })
        .then(({ state }) => {
          if (cancelled) return;
          setLoginState(state);
          if (state.status === "complete") {
            setLogin(null);
            setLoginState(null);
            setMessage("Signed in to OpenCode.");
            refreshRef.current();
          } else if (state.status === "failed" || state.status === "expired") {
            setLogin(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setLoginError(String(err));
        });
    }, 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [login, loginState?.status]);

  const startOpenCodeLogin = async () => {
    setLoginLoading(true);
    setLoginError(null);
    setMessage(null);
    try {
      const { attempt } = await coreCall("opencode.login.start", {});
      setLogin(attempt);
      setLoginState({ status: "pending", message: null });
    } catch (err) {
      setLoginError(String(err));
    } finally {
      setLoginLoading(false);
    }
  };

  const completeOpenCodeLogin = async () => {
    if (!login) return;
    setLoginLoading(true);
    setLoginError(null);
    try {
      await coreCall("opencode.login.complete", {
        attemptId: login.attemptId,
        ...(loginCode.trim().length > 0 ? { code: loginCode.trim() } : {}),
      });
      setLoginState({ status: "pending", message: null });
      setLoginCode("");
    } catch (err) {
      setLoginError(String(err));
    } finally {
      setLoginLoading(false);
    }
  };

  const cancelOpenCodeLogin = async () => {
    if (!login) return;
    try {
      await coreCall("opencode.login.cancel", { attemptId: login.attemptId });
    } catch {
      // best effort
    }
    setLogin(null);
    setLoginState(null);
    setLoginCode("");
    setLoginError(null);
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("Login URL copied.");
    } catch {
      // Clipboard may be unavailable; the URL is still visible.
    }
  };

  const activateAccount = async (credentialId: string, label: string) => {
    setAccountBusy(credentialId);
    setError(null);
    setMessage(null);
    try {
      await coreCall("opencode.account.activate", { credentialId });
      setMessage(`Activated ${label}.`);
      refreshRef.current();
    } catch (err) {
      setError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  const removeAccount = async (credentialId: string, label: string) => {
    if (!window.confirm(`Remove the OpenCode account "${label}"?`)) return;
    setAccountBusy(credentialId);
    setError(null);
    setMessage(null);
    try {
      await coreCall("opencode.account.remove", { credentialId });
      setMessage(`Removed ${label}.`);
      refreshRef.current();
    } catch (err) {
      setError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  const restartOpenCode = async () => {
    setAccountBusy("restart");
    setError(null);
    setMessage(null);
    try {
      await coreCall("opencode.restart", {});
      setMessage("OpenCode restarted; models and accounts reloaded.");
      refreshRef.current();
    } catch (err) {
      setError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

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
    setMessage(null);
    setError(null);
  };

  const saveKey = async (candidate: ProviderOption) => {
    if (!candidate.secretKey || draft.trim().length === 0) return;
    setSaving(candidate.id);
    setError(null);
    setMessage(null);
    try {
      await shell.setSecret(candidate.secretKey, draft.trim());
      setKeyExists((current) => ({ ...current, [candidate.id]: true }));
      setEditing(null);
      setDraft("");
      setMessage(`${candidate.name} key saved to the OS keychain.`);
      onKeySaved(candidate.id);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(null);
    }
  };

  const removeKey = async (candidate: ProviderOption) => {
    if (!candidate.secretKey) return;
    setError(null);
    setMessage(null);
    try {
      await shell.deleteSecret(candidate.secretKey);
      setKeyExists((current) => ({ ...current, [candidate.id]: false }));
      setEditing(null);
      setDraft("");
      setMessage(`${candidate.name} key removed from the keychain.`);
      onKeyRemoved(candidate.id);
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-neutral-700 bg-neutral-900 shadow-xl">
        <div className="flex items-center gap-1 border-b border-neutral-800 px-4 py-2">
          <h2 className="mr-3 text-sm font-semibold text-neutral-100">Settings</h2>
          {TABS.map((entry) => (
            <button
              key={entry.id}
              className={`rounded px-2 py-1 text-xs ${
                tab === entry.id
                  ? "bg-neutral-800 text-neutral-100"
                  : "text-neutral-500 hover:text-neutral-300"
              }`}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
          <button className="ml-auto text-neutral-500 hover:text-neutral-200" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {tab === "connections" && (
            <div className="h-full overflow-y-auto px-5 py-4">
              <p className="text-[10px] uppercase tracking-wide text-neutral-600">Agent</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <button
                  className={`rounded-lg border px-3 py-2 text-left ${
                    agentBackend === "native"
                      ? "border-emerald-800/70 bg-emerald-950/10"
                      : "border-neutral-800 bg-neutral-950/40 hover:border-neutral-700"
                  }`}
                  onClick={() => onSelectBackend("native")}
                >
                  <span className="flex items-center gap-2">
                    <span className="text-sm text-neutral-200">Native</span>
                    {agentBackend === "native" && (
                      <span className="rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] uppercase text-emerald-300">
                        new sessions default
                      </span>
                    )}
                  </span>
                  <p className="mt-0.5 text-[11px] text-neutral-500">
                    jd-harness owns the loop, native tools, MCP, and provider keys.
                  </p>
                </button>

                <div
                  className={`rounded-lg border px-3 py-2 ${
                    agentBackend === "opencode"
                      ? "border-emerald-800/70 bg-emerald-950/10"
                      : "border-neutral-800 bg-neutral-950/40"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-neutral-200">OpenCode</span>
                    {agentBackend === "opencode" && (
                      <span className="rounded bg-emerald-900/60 px-1.5 py-0.5 text-[10px] uppercase text-emerald-300">
                        new sessions default
                      </span>
                    )}
                    <button
                      className="ml-auto rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                      onClick={() => onSelectBackend("opencode")}
                    >
                      Use
                    </button>
                  </div>
                  <p className="mt-0.5 text-[11px] text-neutral-500">
                    Drives the installed OpenCode server and its own login/models. Credentials stay
                    in OpenCode.
                  </p>
                  <p className="mt-1 text-[11px] text-neutral-400">
                    {opencodeStatus
                      ? !opencodeStatus.available
                        ? "Not installed"
                        : `v${opencodeStatus.version ?? "?"} · ${
                            opencodeStatus.running ? "running" : "stopped"
                          } · ${opencodeStatus.authenticated ? "signed in" : "no login"} · ${
                            opencodeStatus.modelCount
                          } models`
                      : "Status not checked"}
                  </p>
                  {opencodeStatus?.error && (
                    <p className="mt-1 text-[11px] text-red-400">{opencodeStatus.error}</p>
                  )}
                  {opencodeStatus &&
                    opencodeStatus.accounts.filter((account) =>
                      account.provider.startsWith("opencode"),
                    ).length > 0 && (
                      <div className="mt-2 rounded border border-neutral-800 bg-neutral-950/50 p-2">
                        <p className="text-[10px] uppercase tracking-wide text-neutral-600">
                          Accounts
                        </p>
                        <div className="mt-1 flex flex-col gap-1">
                          {opencodeStatus.accounts
                            .filter((account) => account.provider.startsWith("opencode"))
                            .map((account) => (
                              <div key={account.id} className="flex items-center gap-1.5">
                                <span className="min-w-0 flex-1 truncate text-[11px] text-neutral-300">
                                  {account.label}
                                </span>
                                <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-[9px] uppercase text-neutral-500">
                                  {account.method === "api" ? "API key" : account.method}
                                </span>
                                {account.active ? (
                                  <span className="shrink-0 rounded bg-emerald-900/60 px-1.5 py-0.5 text-[9px] uppercase text-emerald-300">
                                    active
                                  </span>
                                ) : (
                                  <button
                                    disabled={accountBusy === account.id}
                                    className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-300 hover:bg-neutral-700 disabled:opacity-40"
                                    onClick={() => void activateAccount(account.id, account.label)}
                                  >
                                    Use
                                  </button>
                                )}
                                <button
                                  disabled={accountBusy === account.id}
                                  className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-red-400/80 hover:bg-red-900/30 hover:text-red-300 disabled:opacity-40"
                                  onClick={() => void removeAccount(account.id, account.label)}
                                >
                                  Remove
                                </button>
                              </div>
                            ))}
                        </div>
                        <p className="mt-1 text-[10px] text-neutral-500">
                          If a model fails, remove the stale API key, activate the OAuth account,
                          then restart.
                        </p>
                      </div>
                    )}
                  {opencodeStatus && opencodeStatus.available && !opencodeStatus.authenticated && (
                    <div className="mt-2 rounded border border-amber-900/40 bg-amber-950/20 p-2 text-[11px] text-amber-200/80">
                      <p>Not signed in to OpenCode.</p>
                      {!login && (
                        <button
                          disabled={loginLoading}
                          className="mt-1 rounded bg-amber-700 px-2 py-0.5 text-[11px] text-white hover:bg-amber-600 disabled:opacity-40"
                          onClick={() => void startOpenCodeLogin()}
                        >
                          {loginLoading ? "Starting…" : "Sign in to OpenCode"}
                        </button>
                      )}
                      {login && (
                        <div className="mt-1 flex flex-col gap-1">
                          <p>{login.instructions}</p>
                          <p
                            className="truncate font-mono text-[10px] text-amber-200/60"
                            title={login.url}
                          >
                            {login.url}
                          </p>
                          <div className="flex flex-wrap gap-1">
                            <button
                              className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                              onClick={() => void copyToClipboard(login.url)}
                            >
                              Copy URL
                            </button>
                            <button
                              className="rounded px-2 py-0.5 text-[11px] text-neutral-400 hover:text-neutral-200"
                              onClick={() => void cancelOpenCodeLogin()}
                            >
                              Cancel
                            </button>
                          </div>
                          {(login.paste || login.mode === "code") && (
                            <div className="flex gap-1">
                              <input
                                value={loginCode}
                                onChange={(event) => setLoginCode(event.target.value)}
                                placeholder="Authorization code"
                                className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-[11px] text-neutral-200 outline-none focus:border-neutral-500"
                              />
                              <button
                                disabled={loginLoading || loginCode.trim().length === 0}
                                className="rounded bg-emerald-700 px-2 py-0.5 text-[11px] text-white hover:bg-emerald-600 disabled:opacity-40"
                                onClick={() => void completeOpenCodeLogin()}
                              >
                                Complete
                              </button>
                            </div>
                          )}
                          {!login.paste && login.mode !== "code" && (
                            <p className="text-amber-200/60">
                              Waiting for you to finish in the browser…
                            </p>
                          )}
                        </div>
                      )}
                      {loginState?.status === "failed" && (
                        <p className="mt-1 text-red-400">{loginState.message ?? "Login failed."}</p>
                      )}
                      {loginState?.status === "expired" && (
                        <p className="mt-1 text-red-400">Login expired. Try again.</p>
                      )}
                      {loginError && <p className="mt-1 text-red-400">{loginError}</p>}
                      <p className="mt-1 text-amber-200/60">
                        Or run <span className="font-mono">opencode auth login</span> in a terminal,
                        then Refresh.
                      </p>
                    </div>
                  )}
                  {opencodeModel && (
                    <p className="mt-1 truncate font-mono text-[10px] text-neutral-500">
                      model: {opencodeModel}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1">
                    <button
                      className="rounded bg-neutral-800 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                      onClick={onRefreshOpenCode}
                    >
                      Refresh OpenCode
                    </button>
                    <button
                      disabled={accountBusy === "restart"}
                      className="rounded px-2 py-0.5 text-[11px] text-neutral-500 hover:bg-neutral-800 hover:text-neutral-300 disabled:opacity-40"
                      onClick={() => void restartOpenCode()}
                      title="Restart the local server and clear its in-memory caches"
                    >
                      {accountBusy === "restart" ? "Restarting…" : "Restart + clear cache"}
                    </button>
                  </div>
                </div>
              </div>

              <p className="mt-5 text-[10px] uppercase tracking-wide text-neutral-600">
                Native providers
              </p>
              <p className="mt-1 text-xs text-neutral-500">
                Only used when the active agent is Native. API keys live in the OS keychain — never
                in config.json or the database.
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
                <strong>Subscriptions:</strong> Anthropic does not allow third-party apps to reuse
                Claude Pro/Max login tokens, and ChatGPT subscription auth is tied to Codex. Use an
                Anthropic/OpenAI API key, OpenRouter, or a local model here. Running the official
                Claude Code or Codex CLI is the permitted subscription route.
              </div>
            </div>
          )}

          {tab === "mcp" && (
            <div className="h-full">
              <McpPanel
                embedded
                servers={servers}
                onAdd={onAddServer}
                onRemove={onRemoveServer}
                onRestart={onRestartServer}
                onAuthorize={onAuthorizeServer}
              />
            </div>
          )}

          {tab === "general" && (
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
                    Prompt before tools with side effects (bash, writes, edits, web fetches).
                    Read-only tools run automatically.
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
                    Run every tool without asking. Convenient for trusted workspaces; any explicit
                    deny rule still blocks the call.
                  </p>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
