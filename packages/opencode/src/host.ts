import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
  ModelInfo,
  OpenCodeLoginAttempt,
  OpenCodeStatus,
} from "@jd/contracts";
import { mapOpenCodeEvent } from "./events";
import {
  parseModelId,
  toModelInfo,
  type OpenCodeClientLike,
  type OpenCodeCredential,
  type OpenCodeEvent,
  type OpenCodeModel,
  type OpenCodeProvider,
} from "./types";

export type OpenCodeClientFactory = (
  baseUrl: string,
  authorization: string,
) => Promise<OpenCodeClientLike>;

export interface OpenCodeHostOptions {
  binary?: string;
  startupTimeoutMs?: number;
  clientFactory?: OpenCodeClientFactory;
  logger?: (message: string) => void;
  /** Default directory for model discovery and status refresh. */
  defaultDirectory?: string;
  /** Probe common install paths in addition to PATH (default true). */
  probeCommonPaths?: boolean;
}

const MIN_VERSION = "2.0.18";

/**
 * Owns the local OpenCode server and exposes the small surface the core
 * needs. Credentials stay inside OpenCode: we only ask the server for
 * models/providers and never read its auth store.
 */
export class OpenCodeHost {
  private readonly options: OpenCodeHostOptions;
  private statusValue: OpenCodeStatus = {
    available: false,
    version: null,
    binary: null,
    authenticated: false,
    running: false,
    serverUrl: null,
    error: null,
    providers: [],
    accounts: [],
    modelCount: 0,
  };
  private client: OpenCodeClientLike | null = null;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private resolvedBinary: string | null = null;
  private startPromise: Promise<void> | null = null;
  private stopped = false;
  private eventTask: Promise<void> | null = null;
  private eventGeneration = 0;
  private readonly events = new Set<(event: OpenCodeEvent) => void>();
  private readonly statusListeners = new Set<(status: OpenCodeStatus) => void>();
  private readonly modelCache = new Map<string, ModelInfo[]>();
  private readonly inboxBySession = new Map<string, string>();
  private readonly loginAttempts = new Map<string, string>();

  constructor(options: OpenCodeHostOptions = {}) {
    this.options = options;
  }

  onStatus(listener: (status: OpenCodeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onEvent(listener: (event: OpenCodeEvent) => void): () => void {
    this.events.add(listener);
    return () => {
      this.events.delete(listener);
    };
  }

  status(): OpenCodeStatus {
    return { ...this.statusValue };
  }

  async detect(): Promise<OpenCodeStatus> {
    try {
      const versionText = await this.findBinary();
      if (!versionText) {
        return this.setStatus({
          available: false,
          binary: this.resolvedBinary,
          version: null,
          error: "OpenCode not found in PATH or common install locations",
        });
      }
      const match = /(\d+\.\d+\.\d+)/.exec(versionText);
      const version = match?.[1] ?? null;
      const binary = this.resolvedBinary ?? this.options.binary ?? "opencode";
      if (!version) {
        return this.setStatus({
          available: false,
          binary,
          version: null,
          error: `Unexpected OpenCode version: ${versionText.trim()}`,
        });
      }
      if (!versionAtLeast(version, MIN_VERSION)) {
        return this.setStatus({
          available: true,
          binary,
          version,
          error: `OpenCode ${MIN_VERSION}+ is required (found ${version})`,
        });
      }
      return this.setStatus({ available: true, binary, version, error: null });
    } catch (err) {
      return this.setStatus({
        available: false,
        binary: this.resolvedBinary,
        version: null,
        error: `OpenCode not found: ${errorMessage(err)}`,
      });
    }
  }

  /** Detect, start the local server if needed, and refresh auth/models. */
  async refresh(directory = this.defaultDirectory()): Promise<OpenCodeStatus> {
    const detected = await this.detect();
    if (!detected.available) return detected;
    try {
      await this.ensureStarted();
      const client = this.requireClient();

      let credentials: OpenCodeCredential[] = [];
      try {
        credentials = await client.credential.list();
      } catch {
        // No credentials is a valid state; model listing may still work for
        // local providers, and the UI explains how to log in.
      }
      const authenticated = credentials.some((credential) => credential.active);

      const providers = await client.provider.list({ location: { directory } });
      const models = await client.model.list({ location: { directory } });
      this.modelCache.set(directory, mapModels(models.data));

      return this.setStatus({
        authenticated,
        running: true,
        modelCount: models.data.length,
        providers: providers.data.map((provider: OpenCodeProvider) => ({
          id: provider.id,
          name: provider.name,
          authenticated,
        })),
        accounts: credentials.map((credential) => ({
          id: credential.id,
          provider: credential.integrationID,
          label: credential.label,
          method: credential.value?.type ?? "oauth",
          active: credential.active,
        })),
        error: null,
      });
    } catch (err) {
      return this.setStatus({ error: errorMessage(err) });
    }
  }

  async models(directory = this.defaultDirectory()): Promise<ModelInfo[]> {
    const cached = this.modelCache.get(directory);
    if (cached) return cached;
    await this.ensureStarted();
    const models = await this.requireClient().model.list({ location: { directory } });
    const mapped = mapModels(models.data);
    this.modelCache.set(directory, mapped);
    this.setStatus({ modelCount: mapped.length, error: null });
    return mapped;
  }

  async createSession(input: {
    directory: string;
    title?: string;
    model?: string;
  }): Promise<string> {
    await this.ensureStarted();
    const client = this.requireClient();
    let selected = input.model ? parseModelId(input.model) : null;
    if (!selected) {
      const fallback = await client.model.default({ location: { directory: input.directory } });
      if (fallback.data) {
        selected = {
          providerID: fallback.data.providerID,
          modelID: fallback.data.modelID,
        };
      }
    }

    const session = await client.session.create({
      location: { directory: input.directory },
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(selected
        ? { model: { providerID: selected.providerID, id: selected.modelID } }
        : {}),
    });
    return session.id;
  }

  async prompt(sessionID: string, text: string): Promise<void> {
    await this.ensureStarted();
    const inbox = await this.requireClient().session.prompt({ sessionID, text });
    this.inboxBySession.set(sessionID, inbox.id);
  }

  async switchModel(sessionID: string, model: string): Promise<void> {
    const parsed = parseModelId(model);
    if (!parsed) throw new Error(`Invalid OpenCode model id: ${model}`);
    await this.ensureStarted();
    await this.requireClient().session.switchModel({
      sessionID,
      model: { providerID: parsed.providerID, id: parsed.modelID },
    });
  }

  async sessionExists(sessionID: string): Promise<boolean> {
    await this.ensureStarted();
    try {
      await this.requireClient().session.get({ sessionID });
      return true;
    } catch {
      return false;
    }
  }

  async startLogin(directory = this.defaultDirectory()): Promise<OpenCodeLoginAttempt> {
    await this.ensureStarted();
    const client = this.requireClient();
    const location = { directory };
    const integrations = await client.integration.list({ location });
    const integration =
      integrations.data.find((entry) => entry.id === "opencode") ??
      integrations.data.find((entry) => /opencode console/i.test(entry.name));
    if (!integration) {
      throw new Error("OpenCode Console integration was not found");
    }
    const method = integration.methods.find(
      (entry) => entry.type === "oauth" && typeof entry.id === "string",
    );
    if (!method?.id) {
      throw new Error("OpenCode did not expose an interactive OAuth login method");
    }

    const answer: Record<string, string | number | boolean | string[]> = {};
    for (const field of method.form ?? []) {
      const value = field.default;
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        answer[field.key] = value;
      } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        answer[field.key] = value;
      }
    }

    const result = await client.integration.oauth.connect({
      integrationID: integration.id,
      methodID: method.id,
      location,
      ...(Object.keys(answer).length > 0 ? { answer } : {}),
    });
    this.loginAttempts.set(result.data.attemptID, integration.id);
    return {
      attemptId: result.data.attemptID,
      url: result.data.url,
      instructions: result.data.instructions,
      mode: result.data.mode,
      paste: result.data.paste === true,
    };
  }

  async loginStatus(
    attemptId: string,
    directory = this.defaultDirectory(),
  ): Promise<{ status: "pending" | "complete" | "failed" | "expired"; message: string | null }> {
    const client = this.requireClient();
    const integrationID = this.loginAttempts.get(attemptId) ?? "opencode";
    const result = await client.integration.oauth.status({
      integrationID,
      attemptID: attemptId,
      location: { directory },
    });
    return {
      status: result.data.status,
      message:
        result.data.status === "failed"
          ? (result.data.message ?? "OpenCode login failed")
          : null,
    };
  }

  async completeLogin(
    attemptId: string,
    code: string | undefined,
    directory = this.defaultDirectory(),
  ): Promise<void> {
    const client = this.requireClient();
    const integrationID = this.loginAttempts.get(attemptId) ?? "opencode";
    await client.integration.oauth.complete({
      integrationID,
      attemptID: attemptId,
      location: { directory },
      ...(code !== undefined && code.length > 0 ? { code } : {}),
    });
  }

  async cancelLogin(
    attemptId: string,
    directory = this.defaultDirectory(),
  ): Promise<void> {
    const client = this.requireClient();
    const integrationID = this.loginAttempts.get(attemptId) ?? "opencode";
    try {
      await client.integration.oauth.cancel({
        integrationID,
        attemptID: attemptId,
        location: { directory },
      });
    } finally {
      this.loginAttempts.delete(attemptId);
    }
  }

  async activateCredential(credentialId: string): Promise<void> {
    await this.requireClient().credential.activate({ credentialID: credentialId });
  }

  async removeCredential(credentialId: string): Promise<void> {
    await this.requireClient().credential.remove({ credentialID: credentialId });
  }

  async restart(directory = this.defaultDirectory()): Promise<OpenCodeStatus> {
    await this.stop();
    return this.refresh(directory);
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
  ): Promise<void> {
    await this.requireClient().permission.reply({ sessionID, requestID, decision });
  }

  async interrupt(sessionID: string): Promise<void> {
    const client = this.requireClient();
    try {
      await client.session.interrupt({ sessionID });
      return;
    } catch {
      // Fall through to the legacy command/queued-inbox paths.
    }
    try {
      await client.session.command({
        sessionID,
        name: "session.interrupt",
        text: "",
      });
      return;
    } catch {
      // Fall through to cancelling a queued inbox item.
    }
    const inboxID = this.inboxBySession.get(sessionID);
    if (inboxID) {
      try {
        await client.session.inbox.cancel({ sessionID, inboxID });
      } catch {
        // best effort
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.eventGeneration += 1;
    this.eventTask = null;
    this.client = null;
    this.baseUrl = null;
    const child = this.child;
    this.child = null;
    if (child) {
      child.kill("SIGTERM");
      await delay(100);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    this.setStatus({
      running: false,
      serverUrl: null,
      error: null,
      authenticated: false,
      providers: [],
      accounts: [],
    });
  }

  /** Synchronous best-effort teardown for process exit handlers. */
  stopNow(): void {
    this.stopped = true;
    this.eventGeneration += 1;
    this.eventTask = null;
    this.client = null;
    this.baseUrl = null;
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  private defaultDirectory(): string {
    return this.options.defaultDirectory ?? process.cwd();
  }

  private async findBinary(): Promise<string | null> {
    if (this.resolvedBinary) {
      try {
        return await runCommand(this.resolvedBinary, ["--version"]);
      } catch {
        this.resolvedBinary = null;
      }
    }

    const candidates = new Set<string>();
    if (this.options.binary) candidates.add(this.options.binary);
    candidates.add("opencode");
    if (this.options.probeCommonPaths !== false) {
      candidates.add(path.join(homedir(), ".opencode", "bin", "opencode"));
      candidates.add("/opt/homebrew/bin/opencode");
      candidates.add("/usr/local/bin/opencode");
      candidates.add("/usr/bin/opencode");
    }

    for (const candidate of candidates) {
      try {
        const output = await runCommand(candidate, ["--version"]);
        if (/\d+\.\d+\.\d+/.test(output)) {
          this.resolvedBinary = candidate;
          return output;
        }
      } catch {
        // try the next candidate
      }
    }
    return null;
  }

  private async ensureStarted(): Promise<void> {
    if (this.client) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    this.stopped = false;
    const status = await this.detect();
    if (!status.available || !status.version) {
      throw new Error(status.error ?? "OpenCode is not available");
    }
    if (!versionAtLeast(status.version, MIN_VERSION)) {
      throw new Error(`OpenCode ${MIN_VERSION}+ is required (found ${status.version})`);
    }

    const binary = this.resolvedBinary ?? this.options.binary ?? "opencode";
    const port = await freePort();
    const password = randomBytes(24).toString("base64url");
    const baseUrl = `http://127.0.0.1:${port}`;
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

    const child = spawn(
      binary,
      ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
      {
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.child = child;
    child.stdout?.on("data", () => {
      // Consume the pipe so a chatty server cannot block on stdout.
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = String(chunk).trim();
      if (text.length > 0) this.log(`[opencode] ${text}`);
    });
    child.on("exit", (code) => {
      if (!this.stopped && this.child === child) {
        this.client = null;
        this.setStatus({
          running: false,
          serverUrl: null,
          error: `OpenCode server exited (code ${code ?? "null"})`,
        });
      }
    });

    const timeout = this.options.startupTimeoutMs ?? 12_000;
    const started = Date.now();
    let healthy = false;
    while (Date.now() - started < timeout) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(`${baseUrl}/global/health`, {
          headers: { authorization },
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
        // not ready yet
      }
      await delay(250);
    }
    if (!healthy) {
      child.kill("SIGTERM");
      this.child = null;
      throw new Error(`OpenCode server did not become healthy within ${timeout} ms`);
    }

    try {
      const factory = this.options.clientFactory ?? defaultClientFactory;
      this.client = await factory(baseUrl, authorization);
    } catch (err) {
      child.kill("SIGTERM");
      this.child = null;
      throw err;
    }
    this.baseUrl = baseUrl;
    this.startEvents();
    this.setStatus({
      running: true,
      serverUrl: baseUrl,
      error: null,
    });
  }

  private startEvents(): void {
    const client = this.client;
    if (!client) return;
    const generation = ++this.eventGeneration;
    const task = (async () => {
      while (!this.stopped && this.client === client) {
        try {
          for await (const raw of client.event.subscribe()) {
            const event = mapOpenCodeEvent(raw);
            if (!event) continue;
            for (const listener of this.events) listener(event);
          }
        } catch (err) {
          if (!this.stopped) this.log(`event stream error: ${errorMessage(err)}`);
        }
        if (!this.stopped && this.client === client) await delay(1_000);
      }
    })().finally(() => {
      if (this.eventGeneration === generation) this.eventTask = null;
    });
    this.eventTask = task;
  }

  private requireClient(): OpenCodeClientLike {
    if (!this.client) throw new Error("OpenCode server is not running");
    return this.client;
  }

  private setStatus(patch: Partial<OpenCodeStatus>): OpenCodeStatus {
    this.statusValue = { ...this.statusValue, ...patch };
    for (const listener of this.statusListeners) listener(this.statusValue);
    return this.statusValue;
  }

  private log(message: string): void {
    (this.options.logger ?? console.error)(message);
  }
}

function mapModels(models: OpenCodeModel[]): ModelInfo[] {
  return models
    .filter((model) => model.enabled !== false)
    .map(toModelInfo)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function versionAtLeast(actual: string, minimum: string): boolean {
  const a = actual.split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

function runCommand(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5_000, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a loopback port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

const defaultClientFactory: OpenCodeClientFactory = async (baseUrl, authorization) => {
  // The client package is ESM-only; preserve a native dynamic import from
  // the CommonJS core with a Function wrapper.
  const dynamicImport = new Function(
    "specifier",
    "return import(specifier)",
  ) as (specifier: string) => Promise<any>;
  const module = await dynamicImport("@opencode/client");
  return module.OpenCode.make({
    baseUrl,
    headers: { authorization },
  }) as OpenCodeClientLike;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
