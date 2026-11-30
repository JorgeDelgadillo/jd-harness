import type {
  ContentBlock,
  Message,
  PermissionMode,
  Session,
  ToolCallInfo,
  ToolResultBlock,
  Usage,
} from "@jd/contracts";
import type { OpenCodeEvent, OpenCodeHost } from "@jd/opencode";
import type { PermissionReply, RunnerContext, TurnRunner } from "./runner";
import { EngineError } from "./types";
import { errorMessage, firstLine, newId } from "./util";

interface OpenCodeCallState {
  name: string;
  input: unknown;
  state: ToolCallInfo["state"];
  result: string;
  isError: boolean;
  detail: string | null;
  rawInput: string;
  startedAt: number;
  durationMs: number | null;
}

interface OpenCodeTurnState {
  sessionId: string;
  openCodeSessionId: string;
  assistantId: string;
  abort: AbortController;
  text: string;
  reasoning: string;
  calls: Map<string, OpenCodeCallState>;
  results: ToolResultBlock[];
  usage: Usage | null;
  idleTimer: NodeJS.Timeout | null;
  finished: boolean;
  finish: (outcome: "succeeded" | "failed" | "interrupted", error?: string) => void;
}

interface PendingOpenCodePermission {
  sessionId: string;
  openCodeSessionId: string;
  openCodeRequestId: string;
}

export interface OpenCodeRunnerContext extends RunnerContext {
  getConfig: () => {
    permissionMode: PermissionMode;
    opencodeModel: string;
    now: () => string;
  };
  getHost: () => OpenCodeHost | undefined;
}

/**
 * Manages OpenCode-backed turns, event normalization, permission bridging,
 * and cumulative usage delta accounting for the engine.
 */
export class OpenCodeRunner implements TurnRunner {
  readonly backend = "opencode" as const;
  private readonly turns = new Map<string, OpenCodeTurnState>();
  private readonly sessionMap = new Map<string, string>();
  private readonly permissions = new Map<string, PendingOpenCodePermission>();

  constructor(private readonly ctx: OpenCodeRunnerContext) {}

  async runTurn(session: Session, userContent: string, abort: AbortController): Promise<void> {
    const { storage, emit } = this.ctx;
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const host = this.ctx.getHost();
    emit("turn.started", { sessionId });
    let state: OpenCodeTurnState | null = null;

    try {
      if (!host) {
        throw new EngineError("opencode_unavailable", "OpenCode host is not configured");
      }
      let openCodeStatus = host.status();
      if (!openCodeStatus.authenticated) {
        openCodeStatus = await host.refresh(session.workdir);
      }
      if (!openCodeStatus.authenticated) {
        throw new EngineError(
          "opencode_login_required",
          "OpenCode is not signed in. Open Settings → Connections → OpenCode → Sign in, or run `opencode auth login` in a terminal and refresh.",
        );
      }

      const userMessage: Message = {
        id: newId(),
        sessionId,
        role: "user",
        content: [{ type: "text", text: userContent }],
        createdAt: config.now(),
        usage: null,
      };
      storage.appendMessage(userMessage);
      emit("message.completed", { sessionId, message: userMessage });

      const current = storage.getSession(sessionId);
      if (current && current.title.length === 0) {
        const title = firstLine(userContent);
        storage.setSessionTitle(sessionId, title);
        emit("session.updated", { session: { ...current, title } });
      }

      let openCodeSessionId = storage.getOpenCodeSessionId(sessionId);
      if (openCodeSessionId) {
        const exists = await host.sessionExists(openCodeSessionId).catch(() => false);
        if (!exists) openCodeSessionId = null;
      }
      if (!openCodeSessionId) {
        openCodeSessionId = await host.createSession({
          directory: session.workdir,
          ...(session.title.length > 0
            ? { title: session.title }
            : { title: firstLine(userContent) }),
          ...(config.opencodeModel.length > 0 ? { model: config.opencodeModel } : {}),
        });
        storage.setOpenCodeSessionId(sessionId, openCodeSessionId);
      }
      this.sessionMap.set(openCodeSessionId, sessionId);
      console.error(
        `[opencode] turn session=${sessionId} oc=${openCodeSessionId} model=${config.opencodeModel || "(default)"}`,
      );

      const assistantId = newId();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      let finishFn: (
        outcome: "succeeded" | "failed" | "interrupted",
        error?: string,
      ) => void = () => undefined;

      state = {
        sessionId,
        openCodeSessionId,
        assistantId,
        abort,
        text: "",
        reasoning: "",
        calls: new Map(),
        results: [],
        usage: null,
        idleTimer: null,
        finished: false,
        finish: (outcome, error) => finishFn(outcome, error),
      };

      finishFn = (outcome, error) => {
        const currentState = state;
        if (!currentState || currentState.finished) return;
        currentState.finished = true;
        if (currentState.idleTimer) clearTimeout(currentState.idleTimer);
        this.turns.delete(openCodeSessionId);

        for (const [requestId, pending] of this.permissions) {
          if (pending.sessionId !== sessionId) continue;
          this.permissions.delete(requestId);
          emit("permission.resolved", { requestId, decision: "deny" });
        }

        // The session may have been deleted while the turn was running.
        // Never write a late assistant message into a deleted session.
        if (!storage.getSession(sessionId)) {
          this.ctx.onTurnFinished(sessionId);
          resolveDone();
          return;
        }

        if (error) {
          emit("log", { level: "error", message: error });
          if (currentState.text.length > 0) {
            currentState.text += `\n\n**OpenCode error:** ${error}`;
          }
        }

        const blocks: ContentBlock[] = [];
        if (currentState.text.length > 0) {
          blocks.push({ type: "text", text: currentState.text });
        } else if (error) {
          blocks.push({ type: "text", text: `**OpenCode error:** ${error}` });
        }
        for (const [callId, call] of currentState.calls) {
          blocks.push({
            type: "tool_call",
            callId,
            name: call.name,
            input: call.input,
          });
        }
        if (blocks.length > 0) {
          const message: Message = {
            id: assistantId,
            sessionId,
            role: "assistant",
            content: blocks,
            createdAt: this.ctx.getConfig().now(),
            usage: currentState.usage,
          };
          storage.appendMessage(message);
          emit("message.completed", { sessionId, message });
        }
        if (currentState.results.length > 0) {
          storage.appendMessage({
            id: newId(),
            sessionId,
            role: "user",
            content: currentState.results,
            createdAt: this.ctx.getConfig().now(),
            usage: null,
          });
        }

        this.ctx.onTurnFinished(sessionId);
        if (abort.signal.aborted || outcome === "interrupted") {
          emit("turn.aborted", { sessionId });
        } else {
          emit("turn.completed", { sessionId });
        }
        resolveDone();
      };

      this.turns.set(openCodeSessionId, state);
      abort.signal.addEventListener(
        "abort",
        () => {
          void host.interrupt(openCodeSessionId).catch(() => undefined);
          setTimeout(() => {
            if (state && !state.finished) state.finish("interrupted");
          }, 5_000);
        },
        { once: true },
      );

      await host.prompt(openCodeSessionId, userContent);
      console.error(`[opencode] prompt queued oc=${openCodeSessionId}`);
      await done;
    } catch (err) {
      if (state && !state.finished) {
        state.finish("failed", errorMessage(err));
      } else {
        this.ctx.onTurnFinished(sessionId);
        if (!abort.signal.aborted) {
          const text = errorMessage(err);
          emit("log", { level: "error", message: text });
          const errorNotice: Message = {
            id: newId(),
            sessionId,
            role: "assistant",
            content: [{ type: "text", text: `**OpenCode error:** ${text}` }],
            createdAt: this.ctx.getConfig().now(),
            usage: null,
          };
          storage.appendMessage(errorNotice);
          emit("message.completed", { sessionId, message: errorNotice });
        }
        emit(abort.signal.aborted ? "turn.aborted" : "turn.completed", {
          sessionId,
        });
      }
    }
  }

  abortSession(sessionId: string): void {
    const host = this.ctx.getHost();
    const openCodeTurn = this.turnForSession(sessionId);
    if (openCodeTurn && host) {
      void host.interrupt(openCodeTurn.openCodeSessionId).catch(() => undefined);
    }
    for (const [requestId, pending] of this.permissions) {
      if (pending.sessionId !== sessionId) continue;
      this.permissions.delete(requestId);
      this.ctx.emit("permission.resolved", { requestId, decision: "deny" });
      if (host) {
        void host
          .replyPermission(pending.openCodeSessionId, pending.openCodeRequestId, "reject")
          .catch(() => undefined);
      }
    }
  }

  respondPermission(params: PermissionReply): boolean {
    const pending = this.permissions.get(params.requestId);
    if (!pending) return false;
    this.permissions.delete(params.requestId);
    if (params.decision === "deny") {
      this.recordMetric(pending.sessionId, "permission_denials");
    }
    const decision = params.decision === "deny" ? "reject" : params.remember ? "always" : "once";
    const host = this.ctx.getHost();
    if (host) {
      void host
        .replyPermission(pending.openCodeSessionId, pending.openCodeRequestId, decision)
        .catch((err: unknown) => {
          this.ctx.emit("log", {
            level: "warn",
            message: `OpenCode permission reply failed: ${errorMessage(err)}`,
          });
        });
    }
    this.ctx.emit("permission.resolved", {
      requestId: params.requestId,
      decision: params.decision,
    });
    return true;
  }

  handleEvent(event: OpenCodeEvent): void {
    const state = this.turns.get(event.sessionId);
    if (!state) return;

    switch (event.type) {
      case "text": {
        state.text += event.delta;
        this.ctx.emit("message.delta", {
          sessionId: state.sessionId,
          messageId: state.assistantId,
          delta: event.delta,
        });
        break;
      }
      case "reasoning-start": {
        if (state.reasoning.length > 0 && !state.reasoning.endsWith("\n\n")) {
          state.reasoning += "\n\n";
          this.ctx.emit("message.reasoning.delta", {
            sessionId: state.sessionId,
            messageId: state.assistantId,
            delta: "\n\n",
          });
        }
        break;
      }
      case "reasoning": {
        state.reasoning += event.delta;
        this.ctx.emit("message.reasoning.delta", {
          sessionId: state.sessionId,
          messageId: state.assistantId,
          delta: event.delta,
        });
        break;
      }
      case "tool-start": {
        const call = this.ensureCall(state, event.callId, event.name);
        call.name = event.name;
        call.state = "running";
        call.startedAt = Date.now();
        state.calls.set(event.callId, call);
        this.emitTool(state, event.callId);
        break;
      }
      case "tool-input": {
        const call = this.ensureCall(state, event.callId);
        call.rawInput += event.delta;
        call.detail = partialToolInputDetail(call.rawInput);
        state.calls.set(event.callId, call);
        this.emitTool(state, event.callId);
        break;
      }
      case "tool-input-end": {
        const call = this.ensureCall(state, event.callId);
        call.rawInput = event.text;
        const parsed = parseToolInput(event.text);
        if (parsed !== null) call.input = parsed;
        call.detail = toolInputDetail(parsed ?? event.text);
        state.calls.set(event.callId, call);
        this.emitTool(state, event.callId);
        break;
      }
      case "tool-call": {
        const call = this.ensureCall(state, event.callId);
        call.input = event.input;
        call.state = "running";
        call.detail = toolInputDetail(event.input);
        state.calls.set(event.callId, call);
        this.emitTool(state, event.callId);
        break;
      }
      case "tool-result": {
        const call = this.ensureCall(state, event.callId);
        call.state = event.isError ? "failed" : "done";
        call.result = event.content;
        call.isError = event.isError;
        call.durationMs = Date.now() - call.startedAt;
        state.calls.set(event.callId, call);
        state.results.push({
          type: "tool_result",
          callId: event.callId,
          content: event.content,
          isError: event.isError,
        });
        this.emitTool(state, event.callId);
        break;
      }
      case "status": {
        this.ctx.emit("turn.status", {
          sessionId: state.sessionId,
          status: {
            status: event.status,
            message: event.message,
            attempt: event.attempt,
          },
        });
        break;
      }
      case "permission": {
        if (this.ctx.getConfig().permissionMode === "auto") {
          void this.ctx
            .getHost()
            ?.replyPermission(state.openCodeSessionId, event.requestId, "once")
            .catch(() => undefined);
          break;
        }
        const requestId = newId();
        this.permissions.set(requestId, {
          sessionId: state.sessionId,
          openCodeSessionId: state.openCodeSessionId,
          openCodeRequestId: event.requestId,
        });
        this.recordMetric(state.sessionId, "permission_prompts");
        this.ctx.emit("permission.requested", {
          request: {
            requestId,
            sessionId: state.sessionId,
            call: {
              callId: event.requestId,
              name: event.action,
              input: { resources: event.resources, message: event.message },
            },
          },
        });
        break;
      }
      case "usage":
        this.recordUsage(event.sessionId, event);
        break;
      case "done":
        console.error(
          `[opencode] done session=${event.sessionId} outcome=${event.outcome}${event.error ? ` error=${event.error}` : ""}`,
        );
        if (state.idleTimer) {
          clearTimeout(state.idleTimer);
          state.idleTimer = null;
        }
        state.finish(event.outcome, event.error ?? undefined);
        break;
      case "idle":
        if (!state.idleTimer) {
          state.idleTimer = setTimeout(() => {
            state.finish("succeeded");
          }, 1_500);
        }
        break;
    }
  }

  private ensureCall(state: OpenCodeTurnState, callId: string, name = "tool"): OpenCodeCallState {
    const existing = state.calls.get(callId);
    if (existing) return existing;
    const call: OpenCodeCallState = {
      name,
      input: {},
      state: "running",
      result: "",
      isError: false,
      detail: null,
      rawInput: "",
      startedAt: Date.now(),
      durationMs: null,
    };
    state.calls.set(callId, call);
    return call;
  }

  private emitTool(state: OpenCodeTurnState, callId: string): void {
    const call = state.calls.get(callId);
    if (!call) return;
    const info: ToolCallInfo = {
      callId,
      sessionId: state.sessionId,
      name: call.name,
      input: call.input,
      state: call.state,
      result: call.result.length > 0 ? call.result : null,
      isError: call.isError,
      durationMs: call.durationMs,
      detail: call.detail,
    };
    this.ctx.emit("toolcall.updated", { call: info });
  }

  private recordMetric(
    sessionId: string,
    field: "permission_prompts" | "permission_denials",
  ): void {
    try {
      this.ctx.storage.incrementSessionMetric(sessionId, field, this.ctx.getConfig().now());
    } catch (err) {
      this.ctx.emit("log", {
        level: "warn",
        message: `Failed to record session metric "${field}": ${errorMessage(err)}`,
      });
    }
  }

  private turnForSession(sessionId: string): OpenCodeTurnState | undefined {
    for (const state of this.turns.values()) {
      if (state.sessionId === sessionId) return state;
    }
    return undefined;
  }

  private recordUsage(
    openCodeSessionId: string,
    event: { cost: number; inputTokens: number; outputTokens: number },
  ): void {
    const sessionId = this.sessionMap.get(openCodeSessionId);
    if (!sessionId) return;
    const { storage } = this.ctx;
    const config = this.ctx.getConfig();
    const previousState = storage.getOpenCodeUsageState(sessionId);
    const previous = {
      input: previousState?.inputTokens ?? 0,
      output: previousState?.outputTokens ?? 0,
      cost: previousState?.costUsd ?? 0,
    };
    const current = {
      input: event.inputTokens,
      output: event.outputTokens,
      cost: event.cost,
    };
    const reset =
      current.input < previous.input ||
      current.output < previous.output ||
      current.cost < previous.cost;
    const delta = reset
      ? current
      : {
          input: current.input - previous.input,
          output: current.output - previous.output,
          cost: current.cost - previous.cost,
        };
    storage.setOpenCodeUsageState(sessionId, {
      inputTokens: current.input,
      outputTokens: current.output,
      costUsd: current.cost,
    });

    const state = this.turns.get(openCodeSessionId);
    if (state) {
      state.usage = {
        inputTokens: (state.usage?.inputTokens ?? 0) + delta.input,
        outputTokens: (state.usage?.outputTokens ?? 0) + delta.output,
      };
    }
    if (delta.input === 0 && delta.output === 0 && delta.cost === 0) return;

    storage.appendUsage(
      {
        sessionId,
        provider: "opencode",
        model: config.opencodeModel || "opencode",
        usage: { inputTokens: delta.input, outputTokens: delta.output },
        inputCostUsd: delta.cost,
        outputCostUsd: 0,
      },
      config.now(),
    );
    this.ctx.emit("usage.updated", {
      sessionId,
      usage: storage.getSessionUsage(sessionId),
    });
  }
}

const TOOL_INPUT_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "url",
  "query",
  "description",
  "prompt",
];

/** Parse a fully streamed tool-input JSON text, or null when incomplete. */
function parseToolInput(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * One-line preview for a live tool call: the command/path/pattern when the
 * input has a recognizable shape, otherwise a compact JSON snapshot.
 */
function toolInputDetail(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") return compactLine(input);
  if (typeof input !== "object") return compactLine(String(input));
  if (Array.isArray(input)) {
    const json = JSON.stringify(input);
    return json === "[]" ? null : compactLine(json);
  }
  const record = input as Record<string, unknown>;
  for (const key of TOOL_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      const text = compactLine(value);
      return key === "command" ? `$ ${text}` : text;
    }
  }
  try {
    const json = JSON.stringify(record);
    return json === "{}" ? null : compactLine(json);
  } catch {
    return null;
  }
}

/**
 * Best-effort preview while the arguments JSON is still streaming. Extracts
 * the first recognizable string value; hides raw `{"comm...` fragments.
 */
function partialToolInputDetail(raw: string): string | null {
  const parsed = parseToolInput(raw);
  if (parsed !== null) return toolInputDetail(parsed);
  const match =
    /"(command|path|file_path|filePath|pattern|url|query|description|prompt)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(
      raw,
    );
  if (match) {
    let value = match[2] ?? "";
    try {
      value = JSON.parse(`"${value}"`) as string;
    } catch {
      // Keep the raw partial value when the escapes are incomplete.
    }
    const text = compactLine(value);
    return match[1] === "command" ? `$ ${text}` : text;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return null;
  return trimmed.length > 0 ? compactLine(trimmed) : null;
}

function compactLine(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 157)}…` : oneLine;
}
