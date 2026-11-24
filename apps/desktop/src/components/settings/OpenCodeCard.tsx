import { useEffect, useRef, useState } from "react";
import type {
  AgentBackend,
  OpenCodeLoginAttempt,
  OpenCodeLoginState,
  OpenCodeStatus,
} from "@jd/contracts";
import { coreCall } from "../../api";

interface Props {
  agentBackend: AgentBackend;
  opencodeModel: string;
  opencodeStatus: OpenCodeStatus | null;
  onSelectBackend: (backend: AgentBackend) => void;
  onRefreshOpenCode: () => void;
  onMessage: (message: string | null) => void;
  onError: (error: string | null) => void;
}

export function OpenCodeCard({
  agentBackend,
  opencodeModel,
  opencodeStatus,
  onSelectBackend,
  onRefreshOpenCode,
  onMessage,
  onError,
}: Props) {
  const [login, setLogin] = useState<OpenCodeLoginAttempt | null>(null);
  const [loginState, setLoginState] = useState<OpenCodeLoginState | null>(null);
  const [loginCode, setLoginCode] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [accountBusy, setAccountBusy] = useState<string | null>(null);
  const refreshRef = useRef(onRefreshOpenCode);
  refreshRef.current = onRefreshOpenCode;
  const messageRef = useRef(onMessage);
  messageRef.current = onMessage;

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
            messageRef.current("Signed in to OpenCode.");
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
    onMessage(null);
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
      onMessage("Login URL copied.");
    } catch {
      // Clipboard may be unavailable; the URL is still visible.
    }
  };

  const activateAccount = async (credentialId: string, label: string) => {
    setAccountBusy(credentialId);
    onError(null);
    onMessage(null);
    try {
      await coreCall("opencode.account.activate", { credentialId });
      onMessage(`Activated ${label}.`);
      refreshRef.current();
    } catch (err) {
      onError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  const removeAccount = async (credentialId: string, label: string) => {
    if (!window.confirm(`Remove the OpenCode account "${label}"?`)) return;
    setAccountBusy(credentialId);
    onError(null);
    onMessage(null);
    try {
      await coreCall("opencode.account.remove", { credentialId });
      onMessage(`Removed ${label}.`);
      refreshRef.current();
    } catch (err) {
      onError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  const restartOpenCode = async () => {
    setAccountBusy("restart");
    onError(null);
    onMessage(null);
    try {
      await coreCall("opencode.restart", {});
      onMessage("OpenCode restarted; models and accounts reloaded.");
      refreshRef.current();
    } catch (err) {
      onError(String(err));
    } finally {
      setAccountBusy(null);
    }
  };

  const openCodeAccounts =
    opencodeStatus?.accounts.filter((account) => account.provider.startsWith("opencode")) ?? [];

  return (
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
        Drives the installed OpenCode server and its own login/models. Credentials stay in OpenCode.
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
      {openCodeAccounts.length > 0 && (
        <div className="mt-2 rounded border border-neutral-800 bg-neutral-950/50 p-2">
          <p className="text-[10px] uppercase tracking-wide text-neutral-600">Accounts</p>
          <div className="mt-1 flex flex-col gap-1">
            {openCodeAccounts.map((account) => (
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
            If a model fails, remove the stale API key, activate the OAuth account, then restart.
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
              <p className="truncate font-mono text-[10px] text-amber-200/60" title={login.url}>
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
                <p className="text-amber-200/60">Waiting for you to finish in the browser…</p>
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
            Or run <span className="font-mono">opencode auth login</span> in a terminal, then
            Refresh.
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
  );
}
