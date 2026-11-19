import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/** Secret storage the host needs; the shell wires this to the OS keychain. */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** In-memory fallback (tests, or environments without a keychain bridge). */
export class InMemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export function oauthKey(server: string, part: string): string {
  return `mcp.oauth.${server}.${part}`;
}

export async function clearOAuthCredentials(
  secrets: SecretStore,
  server: string,
): Promise<void> {
  for (const part of ["tokens", "client", "verifier", "discovery"]) {
    await secrets.delete(oauthKey(server, part));
  }
}

export interface AuthorizationRedirect {
  url: string;
  state: string;
}

export interface KeychainOAuthProviderOptions {
  server: string;
  secrets: SecretStore;
  redirectUrl: string;
  clientMetadataUrl?: string;
  onRedirect: (redirect: AuthorizationRedirect) => void | Promise<void>;
}

/**
 * OAuthClientProvider backed by the OS keychain. Tokens, client
 * registration, the PKCE verifier, and discovery state never touch
 * config.json or SQLite.
 *
 * CIMD is preferred when the authorization server advertises support and
 * a `clientMetadataUrl` is configured; the SDK otherwise falls back to
 * dynamic registration (deprecated, but still the only option for many
 * deployed servers during the transition window).
 */
export class KeychainOAuthProvider implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly clientMetadataUrl?: string;
  lastState: string | null = null;
  pendingAuthorizationUrl: string | null = null;

  private readonly server: string;
  private readonly secrets: SecretStore;
  private readonly onRedirect: (redirect: AuthorizationRedirect) => void | Promise<void>;

  constructor(options: KeychainOAuthProviderOptions) {
    this.server = options.server;
    this.secrets = options.secrets;
    this.redirectUrl = options.redirectUrl;
    if (options.clientMetadataUrl !== undefined) {
      this.clientMetadataUrl = options.clientMetadataUrl;
    }
    this.onRedirect = options.onRedirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "jd-harness",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    };
  }

  async state(): Promise<string> {
    this.lastState = randomUUID();
    return this.lastState;
  }

  async clientInformation(
    ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthClientInformation | undefined> {
    return this.read<StoredOAuthClientInformation>("client", ctx?.issuer);
  }

  async saveClientInformation(
    information: StoredOAuthClientInformation,
    _ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    await this.write("client", information);
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    return this.read<StoredOAuthTokens>("tokens", ctx?.issuer);
  }

  async saveTokens(tokens: StoredOAuthTokens, _ctx?: OAuthClientInformationContext): Promise<void> {
    await this.write("tokens", tokens);
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    await this.secrets.set(oauthKey(this.server, "verifier"), verifier);
  }

  async codeVerifier(): Promise<string> {
    const value = await this.secrets.get(oauthKey(this.server, "verifier"));
    if (!value) throw new Error("no OAuth code verifier saved for this server");
    return value;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.write("discovery", state);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return this.read<OAuthDiscoveryState>("discovery");
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    this.pendingAuthorizationUrl = url.href;
    if (!this.lastState) throw new Error("OAuth state was not generated before the redirect");
    await this.onRedirect({ url: url.href, state: this.lastState });
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    const parts =
      scope === "all" ? ["tokens", "client", "verifier", "discovery"] : [scope];
    for (const part of parts) await this.secrets.delete(oauthKey(this.server, part));
  }

  private async read<T>(part: string, issuer?: string): Promise<T | undefined> {
    const raw = await this.secrets.get(oauthKey(this.server, part));
    if (!raw) return undefined;
    let parsed: T & { issuer?: string };
    try {
      parsed = JSON.parse(raw) as T & { issuer?: string };
    } catch {
      return undefined;
    }
    if (issuer && parsed.issuer && !issuerMatches(parsed.issuer, issuer)) return undefined;
    return parsed;
  }

  private async write(part: string, value: unknown): Promise<void> {
    await this.secrets.set(oauthKey(this.server, part), JSON.stringify(value));
  }
}

function issuerMatches(a: string, b: string): boolean {
  return a === b || a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

export interface LoopbackAuthServerOptions {
  /** TCP port on 127.0.0.1; 0 asks the OS for an ephemeral port. */
  port: number;
  /** How long a single authorization round may wait, in ms. */
  timeoutMs?: number;
}

interface Waiter {
  resolve: (params: URLSearchParams) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Minimal loopback redirect endpoint for native-app OAuth (RFC 8252).
 * Binds to 127.0.0.1 only and dispatches callbacks by OAuth `state`.
 */
export class LoopbackAuthServer {
  private server: Server | null = null;
  private redirectUrl: string | null = null;
  private readonly waiters = new Map<string, Waiter>();
  private readonly timeoutMs: number;

  constructor(private readonly options: LoopbackAuthServerOptions) {
    this.timeoutMs = options.timeoutMs ?? 5 * 60_000;
  }

  async start(): Promise<string> {
    if (this.redirectUrl) return this.redirectUrl;

    const server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("OAuth callback server did not bind to a TCP port");
    }
    this.server = server;
    this.redirectUrl = `http://127.0.0.1:${address.port}/callback`;
    return this.redirectUrl;
  }

  /** The loopback redirect URL once the server is listening. */
  get callbackUrl(): string | null {
    return this.redirectUrl;
  }

  /** Wait for the authorization server to redirect the browser back. */
  waitFor(state: string): Promise<URLSearchParams> {
    return new Promise<URLSearchParams>((resolve, reject) => {
      const existing = this.waiters.get(state);
      if (existing) {
        clearTimeout(existing.timer);
        existing.reject(new Error("A newer authorization attempt replaced this one"));
      }
      const timer = setTimeout(() => {
        this.waiters.delete(state);
        reject(new Error("Timed out waiting for the browser authorization"));
      }, this.timeoutMs);
      this.waiters.set(state, { resolve, reject, timer });
    });
  }

  cancel(state: string): void {
    const waiter = this.waiters.get(state);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(state);
    waiter.reject(new Error("Authorization cancelled"));
  }

  async stop(): Promise<void> {
    for (const [state, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Authorization server stopped"));
      this.waiters.delete(state);
    }
    const server = this.server;
    this.server = null;
    this.redirectUrl = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const state = url.searchParams.get("state") ?? "";
    const waiter = this.waiters.get(state);
    if (!waiter) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Unknown or expired authorization request. Return to jd-harness and try again.");
      return;
    }
    clearTimeout(waiter.timer);
    this.waiters.delete(state);

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><meta charset=utf-8><title>jd-harness</title>" +
        "<body style=\"font-family:system-ui;background:#0a0a0a;color:#e5e5e5;padding:3rem\">" +
        "<h2>Authorization complete</h2><p>You can close this tab and return to jd-harness.</p></body>",
    );

    if (url.searchParams.has("error")) {
      // Never surface the error description: it is attacker-controlled.
      waiter.reject(new Error("Authorization was denied or failed"));
      return;
    }
    waiter.resolve(url.searchParams);
  }
}

/**
 * Open a URL in the user's default browser. Only HTTP(S) is allowed:
 * the authorization URL is built from server-provided metadata.
 */
export function openExternal(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;

  const platform = process.platform;
  const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", parsed.href] : [parsed.href];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // No browser available: the UI also shows the URL as a fallback.
    });
    child.unref();
  } catch {
    // best effort
  }
}
