import readline from "node:readline";
import type { CoreResponse, WireMessage } from "@jd/contracts";
import type { SecretStore } from "@jd/mcp";
import { dispatchCommand, type Engine } from "../engine";
import { EngineError, type SecretsProvider } from "../types";
import { errorMessage, newId } from "../util";

interface WireRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

type Dispatcher = (request: WireRequest) => Promise<unknown>;

/**
 * JSON Lines wire shared with the shell. stdout carries events,
 * responses, and shell-directed requests (secrets.get). stdin receives
 * UI commands (relayed by the shell) and responses to our requests.
 * stdout is reserved for the protocol; logs go to stderr.
 */
export class Wire {
  private readonly pending = new Map<string, (response: CoreResponse) => void>();
  private dispatcher: Dispatcher | null = null;

  constructor(private readonly writeLine: (line: string) => void) {}

  setDispatcher(dispatcher: Dispatcher): void {
    this.dispatcher = dispatcher;
  }

  write(message: WireMessage): void {
    this.writeLine(JSON.stringify(message));
  }

  /** Fire a request at the shell and await its response. */
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = newId();
    const response = await new Promise<CoreResponse>((resolve) => {
      this.pending.set(id, resolve);
      this.write({ kind: "request", id, method, params });
    });
    if (response.error) {
      throw new EngineError(response.error.code, response.error.message);
    }
    return response.result ?? null;
  }

  handleLine(line: string): void {
    let message: WireMessage;
    try {
      message = JSON.parse(line) as WireMessage;
    } catch {
      return; // ignore malformed lines
    }

    if (message.kind === "response") {
      const waiter = this.pending.get(message.id);
      if (waiter) {
        this.pending.delete(message.id);
        waiter(message);
      }
      return;
    }

    if (message.kind === "request") {
      void this.dispatch(message);
    }
  }

  private async dispatch(request: {
    id: string;
    method: string;
    params?: Record<string, unknown>;
  }): Promise<void> {
    try {
      if (!this.dispatcher) {
        throw new EngineError("no_dispatcher", "No dispatcher attached");
      }
      const result = await this.dispatcher({
        id: request.id,
        method: request.method,
        params: request.params ?? {},
      });
      this.write({ kind: "response", id: request.id, result: result ?? null });
    } catch (err) {
      this.write({
        kind: "response",
        id: request.id,
        error: {
          code: err instanceof EngineError ? err.code : "internal_error",
          message: errorMessage(err),
        },
      });
    }
  }
}

/** Secrets fetched from the shell's keychain bridge over the wire. */
export class WireSecrets implements SecretsProvider, SecretStore {
  constructor(private readonly wire: Wire) {}

  async get(key: string): Promise<string | null> {
    try {
      const value = await this.wire.request("secrets.get", { key });
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await this.wire.request("secrets.set", { key, value });
  }

  async delete(key: string): Promise<void> {
    await this.wire.request("secrets.delete", { key });
  }
}

/** Wire the engine to stdio; call once from main. */
export function runStdio(engine: Engine, wire: Wire, input: NodeJS.ReadableStream): void {
  wire.setDispatcher(async (request) => dispatchCommand(engine, request.method, request.params));
  engine.onEvent((event) => wire.write(event));

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length > 0) wire.handleLine(trimmed);
  });
}
