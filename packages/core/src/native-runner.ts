import type {
  BtwMessage,
  BtwThread,
  ContentBlock,
  Message,
  PermissionRequest,
  Session,
  ToolCallInfo,
  ToolResultBlock,
  Usage,
} from "@jd/contracts";
import type { LlmProvider, ProviderMessage, ProviderRequest } from "@jd/providers";
import {
  buildBtwSystemPrompt,
  buildMainSessionSnapshot,
  formatBtwTranscript,
  READ_ONLY_BTW_TOOLS,
  selectBtwTools,
} from "./btw";
import {
  buildContextReport,
  buildProviderMessages,
  buildSystemPrompt,
  estimateTokens,
  formatContextReport,
  historyTokenCount,
  splitForCompaction,
  toToolSchemas,
} from "./context";
import { formatArtifactReference, formatTaskStatePrompt, isTaskStateEmpty } from "./continuity";
import type { EngineConfig } from "./engine";
import { buildRememberRule, PermissionEngine } from "./permissions";
import type { PermissionReply, RunnerContext, TurnRunner } from "./runner";
import {
  discoverSkills,
  formatActiveSkillBlock,
  formatSkillCatalogPrompt,
  loadSkillDocument,
} from "./skills";
import { EngineError, type SecretsProvider, type Tool } from "./types";
import { errorMessage, firstLine, newId, truncate } from "./util";

interface PermissionDecision {
  effect: "allow" | "deny";
  remember: boolean;
}

interface PendingPermission {
  sessionId: string;
  threadId?: string;
  request: PermissionRequest;
  resolve: (decision: PermissionDecision) => void;
}

interface PendingToolCall {
  callId: string;
  name: string;
  input: unknown;
}

export interface NativeRunnerContext extends RunnerContext {
  secrets: SecretsProvider;
  getProvider: () => LlmProvider;
  getConfig: () => EngineConfig;
  getTools: (sessionId: string) => Map<string, Tool>;
  getBaseNativeTools: () => Map<string, Tool>;
  getNativeToolNames: () => ReadonlySet<string>;
  onBtwTurnFinished: (threadId: string) => void;
}

/**
 * Runs native jd-harness turns: streaming provider calls with retry,
 * incremental context compaction, permission-gated tool execution, and
 * usage/cost recording.
 */
export class NativeRunner implements TurnRunner {
  readonly backend = "native" as const;
  private readonly pendingPermissions = new Map<string, PendingPermission>();

  constructor(private readonly ctx: NativeRunnerContext) {}

  async runTurn(session: Session, userContent: string, abort: AbortController): Promise<void> {
    const { storage, emit } = this.ctx;
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const permissions = new PermissionEngine(storage.listRules());

    emit("turn.started", { sessionId });
    let iteration = 0;

    try {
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

      while (!abort.signal.aborted) {
        if (iteration >= config.maxIterations) {
          emit("log", {
            level: "warn",
            message: `Turn hit the iteration cap (${config.maxIterations}); stopping.`,
          });
          break;
        }
        iteration += 1;

        const step = await this.runModelStep(session, abort, iteration);
        if (!step || step.calls.length === 0 || abort.signal.aborted) break;
        await this.runToolCalls(session, abort, permissions, step.calls);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        emit("log", { level: "error", message: errorMessage(err) });
      }
    } finally {
      this.ctx.onTurnFinished(sessionId);
      if (abort.signal.aborted) {
        emit("turn.aborted", { sessionId });
      } else {
        emit("turn.completed", { sessionId });
      }
    }
  }

  abortSession(sessionId: string): void {
    // Pending main-turn permission prompts resolve as "deny" so nothing hangs;
    // BTW permission prompts are managed separately by abortBtwThread.
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.sessionId !== sessionId || pending.threadId !== undefined) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({ effect: "deny", remember: false });
      this.ctx.emit("permission.resolved", { requestId, decision: "deny" });
    }
  }

  abortBtwThread(threadId: string): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.threadId !== threadId) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({ effect: "deny", remember: false });
      this.ctx.emit("permission.resolved", { requestId, decision: "deny" });
    }
  }

  /** Re-emit any still-pending permission prompts when a session is reopened. */
  replayPendingPermissions(sessionId: string): void {
    for (const pending of this.pendingPermissions.values()) {
      if (pending.sessionId !== sessionId) continue;
      this.ctx.emit("permission.requested", { request: pending.request });
    }
  }

  /**
   * Run an isolated BTW side-conversation turn. Messages and tool results
   * are written exclusively to `btw_messages` and never touch the main
   * session's transcript or artifacts.
   */
  async runBtwTurn(
    session: Session,
    thread: BtwThread,
    userContent: string,
    abort: AbortController,
  ): Promise<void> {
    const { storage, emit } = this.ctx;
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const threadId = thread.id;
    const permissions = new PermissionEngine(storage.listRules());

    emit("btw.turn.started", { sessionId, threadId });
    let iteration = 0;

    try {
      const userMessage: BtwMessage = {
        id: newId(),
        threadId,
        role: "user",
        content: [{ type: "text", text: userContent }],
        createdAt: config.now(),
        usage: null,
      };
      storage.appendBtwMessage(userMessage);
      emit("btw.message.completed", { sessionId, threadId, message: userMessage });

      const current = storage.getBtwThread(threadId);
      if (current && current.title.length === 0) {
        const title = firstLine(userContent);
        const now = config.now();
        storage.setBtwThreadTitle(threadId, title, now);
        emit("btw.updated", { thread: { ...current, title, updatedAt: now } });
      }

      while (!abort.signal.aborted) {
        if (iteration >= config.maxIterations) {
          emit("log", {
            level: "warn",
            message: `BTW turn hit the iteration cap (${config.maxIterations}); stopping.`,
          });
          break;
        }
        iteration += 1;

        const step = await this.runBtwModelStep(session, thread, abort);
        if (!step || step.calls.length === 0 || abort.signal.aborted) break;
        await this.runBtwToolCalls(session, thread, abort, permissions, step.calls);
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        emit("log", { level: "error", message: errorMessage(err) });
      }
    } finally {
      this.ctx.onBtwTurnFinished(threadId);
      if (abort.signal.aborted) {
        emit("btw.turn.aborted", { sessionId, threadId });
      } else {
        emit("btw.turn.completed", { sessionId, threadId });
      }
    }
  }

  /**
   * Distill a BTW thread into a concise summary for explicit `/btw:summarize` handoff.
   */
  async summarizeBtwThread(
    session: Session,
    thread: BtwThread,
    messages: BtwMessage[],
  ): Promise<string> {
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    const apiKey = await this.requireApiKey();
    const transcript = formatBtwTranscript(messages);
    if (transcript.trim().length === 0) {
      throw new EngineError("btw_empty", "Nothing to summarize in this BTW thread.");
    }

    const system = [
      "You distill a side conversation (BTW) into a concise handoff note for the main coding session.",
      "Preserve key findings, decisions, relevant file paths, and actionable takeaways.",
      "Be dense and direct. Output only the summary.",
    ].join(" ");

    let text = "";
    let usage: Usage | null = null;
    for await (const event of provider.stream(
      {
        system,
        model: config.model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Summarize this BTW (${thread.mode}) discussion for the main session:\n\n${transcript}`,
              },
            ],
          },
        ],
        tools: [],
        maxTokens: Math.min(2_048, config.maxTokens),
      },
      apiKey,
    )) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "message_done") usage = event.usage;
    }

    if (usage) this.recordUsage(session.id, usage);
    const summary = text.trim();
    if (summary.length === 0) {
      throw new EngineError("btw_summarize_failed", "Provider returned an empty BTW summary.");
    }
    return summary;
  }

  respondPermission(params: PermissionReply): boolean {
    const pending = this.pendingPermissions.get(params.requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(params.requestId);
    if (params.decision === "deny") {
      this.recordMetric(pending.sessionId, "permission_denials");
    }
    pending.resolve({ effect: params.decision, remember: params.remember });
    this.ctx.emit("permission.resolved", {
      requestId: params.requestId,
      decision: params.decision,
    });
    return true;
  }

  private recordMetric(
    sessionId: string,
    field: "compactions" | "retries" | "permission_prompts" | "permission_denials" | "aborts",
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

  private async runModelStep(
    session: Session,
    abort: AbortController,
    step: number,
  ): Promise<{ calls: PendingToolCall[] } | null> {
    const { storage, secrets, emit } = this.ctx;
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const tools = this.ctx.getTools(sessionId);

    const requiresKey = provider.requiresApiKey !== false;
    let apiKey = "";
    if (requiresKey) {
      apiKey = (await secrets.get(config.secretKey)) ?? "";
      if (!apiKey) {
        emit("secrets.missing", { key: config.secretKey });
        throw new EngineError("missing_secret", `Secret "${config.secretKey}" is not set.`);
      }
    }

    const availableSkills = discoverSkills(session.workdir);
    const skillCatalogPrompt = formatSkillCatalogPrompt(availableSkills);
    const activeSkillBlocks: string[] = [];
    for (const skillId of storage.getSessionSkills(sessionId)) {
      const loaded = loadSkillDocument(session.workdir, skillId);
      if (loaded) activeSkillBlocks.push(formatActiveSkillBlock(loaded));
    }

    const taskState = storage.getTaskState(sessionId);
    const taskStateBlock =
      taskState && !isTaskStateEmpty(taskState) ? formatTaskStatePrompt(taskState) : "";

    const baseSystem = buildSystemPrompt(session.workdir, [...tools.keys()], config.now());
    const systemWithoutDynamicSections =
      skillCatalogPrompt.length > 0 ? `${baseSystem}\n\n${skillCatalogPrompt}` : baseSystem;
    const dynamicSections = [
      ...(taskStateBlock.length > 0 ? [taskStateBlock] : []),
      ...activeSkillBlocks,
    ];
    const system =
      dynamicSections.length > 0
        ? `${systemWithoutDynamicSections}\n\n${dynamicSections.join("\n\n")}`
        : systemWithoutDynamicSections;

    const dynamicTokens =
      (taskStateBlock.length > 0 ? estimateTokens(taskStateBlock) : 0) +
      activeSkillBlocks.reduce((sum, block) => sum + estimateTokens(block), 0);
    const historyBudget = Math.max(
      Math.floor(config.maxContextTokens * 0.25),
      config.maxContextTokens - dynamicTokens,
    );

    const history = storage.listMessages(sessionId);
    const { messages, taskStateMessageCount } = await this.buildContext(
      session,
      history,
      apiKey,
      historyBudget,
    );

    const request: ProviderRequest = {
      system,
      model: config.model,
      messages,
      tools: toToolSchemas(tools),
      maxTokens: config.maxTokens,
    };

    if (config.inspectContext) {
      const report = buildContextReport({
        sessionId,
        step,
        model: request.model,
        maxContextTokens: config.maxContextTokens,
        system: systemWithoutDynamicSections,
        tools: request.tools,
        nativeToolNames: this.ctx.getNativeToolNames(),
        messages: request.messages,
        taskStateMessageCount,
        activeSkills: activeSkillBlocks,
        extraTaskState: taskStateBlock.length > 0 ? [taskStateBlock] : [],
      });
      emit("context.inspected", { report });
      emit("log", { level: "info", message: formatContextReport(report) });
    }

    const assistantId = newId();
    let text = "";
    const calls: PendingToolCall[] = [];
    let usage: Usage | null = null;
    let aborted = false;

    let emitted = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        for await (const event of provider.stream(request, apiKey, abort.signal)) {
          emitted = true;
          if (event.type === "text_delta") {
            text += event.text;
            emit("message.delta", { sessionId, messageId: assistantId, delta: event.text });
          } else if (event.type === "tool_call") {
            calls.push({ callId: event.callId, name: event.name, input: event.input });
          } else if (event.type === "message_done") {
            usage = event.usage;
          }
        }
        break;
      } catch (err) {
        if (abort.signal.aborted) {
          aborted = true;
          break;
        }
        if (attempt < MAX_PROVIDER_RETRIES && !emitted && isRetryableProviderError(err)) {
          const delayMs = PROVIDER_RETRY_BASE_MS * 2 ** attempt;
          emit("log", {
            level: "warn",
            message: `Provider error; retrying in ${delayMs}ms (attempt ${attempt + 2}/${MAX_PROVIDER_RETRIES + 1}): ${errorMessage(err)}`,
          });
          await abortableDelay(delayMs, abort.signal);
          if (abort.signal.aborted) {
            aborted = true;
            break;
          }
          this.recordMetric(sessionId, "retries");
          continue;
        }
        throw err;
      }
    }

    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: "text", text });
    // An aborted step never executed its tool calls, so only persist the
    // partial text; an unanswered tool_call would corrupt the next turn's
    // provider history.
    if (!aborted) {
      for (const call of calls) {
        blocks.push({
          type: "tool_call",
          callId: call.callId,
          name: call.name,
          input: call.input,
        });
      }
    }
    if (blocks.length > 0) {
      const message: Message = {
        id: assistantId,
        sessionId,
        role: "assistant",
        content: blocks,
        createdAt: config.now(),
        usage,
      };
      storage.appendMessage(message);
      emit("message.completed", { sessionId, message });
    }

    if (usage) {
      this.recordUsage(sessionId, usage);
    }

    return aborted ? null : { calls };
  }

  /**
   * Near the context window, replace the oldest messages with a running
   * summary. The full transcript stays on disk; only the model context is
   * compacted. Summaries are stored per session and extended incrementally.
   */
  private async buildContext(
    session: Session,
    history: Message[],
    apiKey: string,
    maxContextTokens: number,
  ): Promise<{ messages: ProviderMessage[]; taskStateMessageCount: number }> {
    const plan = splitForCompaction(history, maxContextTokens);
    if (!plan.needed) {
      return {
        messages: buildProviderMessages(history, maxContextTokens),
        taskStateMessageCount: 0,
      };
    }

    try {
      const summary = await this.extendSummary(session, plan.head, apiKey);
      this.ctx.emit("log", {
        level: "info",
        message: `Compacted ${plan.head.length} earlier messages in session ${session.id}.`,
      });
      return {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Summary of the earlier conversation (the full transcript is on disk):\n\n${summary}`,
              },
            ],
          },
          ...plan.tail.map((message) => ({ role: message.role, content: message.content })),
        ],
        taskStateMessageCount: 1,
      };
    } catch (err) {
      this.ctx.emit("log", {
        level: "warn",
        message: `Context compaction failed; falling back to trimming: ${errorMessage(err)}`,
      });
      return {
        messages: buildProviderMessages(history, maxContextTokens),
        taskStateMessageCount: 0,
      };
    }
  }

  private async extendSummary(session: Session, head: Message[], apiKey: string): Promise<string> {
    const { storage } = this.ctx;
    const config = this.ctx.getConfig();
    const existing = storage.getSummary(session.id);
    const existingIndex = existing
      ? head.findIndex((message) => message.id === existing.throughMessageId)
      : -1;
    const fresh = existing && existingIndex >= 0 ? head.slice(existingIndex + 1) : head;
    let running = existing && existingIndex >= 0 ? existing.summary : "";

    if (fresh.length === 0 && running.length > 0) return running;

    const batchLimit = Math.max(1_000, Math.floor(config.maxContextTokens * 0.5));
    let batch: Message[] = [];
    let batchTokens = 0;

    const flush = async () => {
      if (batch.length === 0) return;
      running = await this.summarizeBatch(session, running, batch, apiKey);
      const last = batch[batch.length - 1] as Message;
      const now = config.now();
      storage.setSummary(session.id, last.id, running, now);
      this.recordMetric(session.id, "compactions");
      batch = [];
      batchTokens = 0;
    };

    for (const message of fresh) {
      const tokens = historyTokenCount([message]);
      if (batch.length > 0 && batchTokens + tokens > batchLimit) {
        await flush();
      }
      batch.push(message);
      batchTokens += tokens;
    }
    await flush();

    if (running.length === 0) throw new Error("summarizer returned no text");
    return running;
  }

  private async summarizeBatch(
    session: Session,
    running: string,
    batch: Message[],
    apiKey: string,
  ): Promise<string> {
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    const messages: ProviderMessage[] = [];
    if (running.length > 0) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: `Running summary so far:\n\n${running}` }],
      });
    }
    for (const message of batch) {
      messages.push({ role: message.role, content: compactBlocks(message.content) });
    }

    const system = [
      "You maintain a compact running summary of a long coding conversation.",
      "Preserve: user goals and constraints, decisions made, files and paths touched,",
      "code changes, tool outcomes and errors, unresolved questions, and next steps.",
      "Write prose, not JSON. Be dense but specific. Output only the updated summary.",
    ].join(" ");

    let text = "";
    let usage: Usage | null = null;
    for await (const event of provider.stream(
      {
        system,
        model: config.model,
        messages,
        tools: [],
        maxTokens: Math.min(2_048, config.maxTokens),
      },
      apiKey,
    )) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "message_done") usage = event.usage;
    }

    if (usage) this.recordUsage(session.id, usage);
    const summary = text.trim();
    if (summary.length === 0) throw new Error("summarizer returned no text");
    return summary;
  }

  private recordUsage(sessionId: string, usage: Usage): void {
    const { storage, emit } = this.ctx;
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    const price = provider.priceFor?.(config.model) ?? null;
    storage.appendUsage(
      {
        sessionId,
        provider: provider.name,
        model: config.model,
        usage,
        inputCostUsd: price ? (usage.inputTokens / 1_000_000) * price.inputPerMTok : null,
        outputCostUsd: price ? (usage.outputTokens / 1_000_000) * price.outputPerMTok : null,
      },
      config.now(),
    );
    emit("usage.updated", { sessionId, usage: storage.getSessionUsage(sessionId) });
  }

  private async runToolCalls(
    session: Session,
    abort: AbortController,
    permissions: PermissionEngine,
    calls: PendingToolCall[],
  ): Promise<void> {
    const { storage, emit } = this.ctx;
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const tools = this.ctx.getTools(sessionId);
    const results: ToolResultBlock[] = [];

    for (const call of calls) {
      if (abort.signal.aborted) {
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: "Tool call aborted by user.",
          isError: true,
        });
        continue;
      }

      const info: ToolCallInfo = {
        callId: call.callId,
        sessionId,
        name: call.name,
        input: call.input,
        state: "pending",
        result: null,
        isError: false,
        durationMs: null,
      };
      const emitCall = () => emit("toolcall.updated", { call: { ...info } });
      emitCall();

      const input =
        call.input != null && typeof call.input === "object"
          ? (call.input as Record<string, unknown>)
          : {};

      const tool = tools.get(call.name);
      if (!tool) {
        info.state = "failed";
        info.isError = true;
        info.result = `Unknown tool: ${call.name}`;
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: info.result,
          isError: true,
        });
        continue;
      }

      let effect = permissions.decide(call.name, input);
      if (effect === "ask" && config.permissionMode === "auto") {
        effect = "allow";
      }
      if (effect === "ask") {
        const decision = await this.requestPermission(sessionId, call);
        effect = decision.effect;
        if (decision.remember) {
          const rule = buildRememberRule(call.name, input, decision.effect, config.now());
          storage.addRule(rule, config.now());
          permissions = new PermissionEngine(storage.listRules());
        }
      }
      if (effect === "deny") {
        info.state = "denied";
        info.isError = true;
        info.result = "Permission denied by the user or a permission rule.";
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: "The user or a permission rule denied this tool call.",
          isError: true,
        });
        continue;
      }

      info.state = "running";
      emitCall();
      const startedAt = Date.now();
      try {
        const result = await tool.execute(input, {
          workdir: session.workdir,
          signal: abort.signal,
        });
        info.state = result.isError ? "failed" : "done";
        info.isError = result.isError;
        info.result = truncate(result.content, config.toolCardCap);
        let modelContent = truncate(result.content, config.toolResultCap);
        if (result.content.length > config.toolResultCap && call.name !== "read_artifact") {
          try {
            const ref = storage.saveArtifact({
              id: newId(),
              sessionId,
              toolName: call.name,
              content: result.content,
              preview: modelContent,
              createdAt: config.now(),
            });
            modelContent = formatArtifactReference(ref, modelContent);
          } catch (artifactErr) {
            emit("log", {
              level: "warn",
              message: `Failed to persist tool output artifact for ${call.name}: ${errorMessage(artifactErr)}`,
            });
          }
        }
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: modelContent,
          isError: result.isError,
        });
      } catch (err) {
        info.state = "failed";
        info.isError = true;
        info.result = errorMessage(err);
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: `Tool execution failed: ${errorMessage(err)}`,
          isError: true,
        });
      }
      info.durationMs = Date.now() - startedAt;
      emitCall();
    }

    if (results.length > 0) {
      // Results ride in a user-role message; the UI shows them on the
      // tool-call cards, so no event is emitted for this message.
      const message: Message = {
        id: newId(),
        sessionId,
        role: "user",
        content: results,
        createdAt: config.now(),
        usage: null,
      };
      storage.appendMessage(message);
    }
  }

  private async requireApiKey(): Promise<string> {
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    if (provider.requiresApiKey === false) return "";
    const apiKey = (await this.ctx.secrets.get(config.secretKey)) ?? "";
    if (!apiKey) {
      this.ctx.emit("secrets.missing", { key: config.secretKey });
      throw new EngineError("missing_secret", `Secret "${config.secretKey}" is not set.`);
    }
    return apiKey;
  }

  private async runBtwModelStep(
    session: Session,
    thread: BtwThread,
    abort: AbortController,
  ): Promise<{ calls: PendingToolCall[] } | null> {
    const { storage, emit } = this.ctx;
    const provider = this.ctx.getProvider();
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const threadId = thread.id;
    const apiKey = await this.requireApiKey();

    const tools = selectBtwTools(
      thread.mode,
      this.ctx.getTools(sessionId),
      this.ctx.getBaseNativeTools(),
    );

    const mainSnapshot =
      thread.mode === "tangent"
        ? ""
        : buildMainSessionSnapshot({
            messages: storage.listMessages(sessionId),
            taskState: storage.getTaskState(sessionId),
            summary: storage.getSummary(sessionId)?.summary ?? null,
          });

    const system = buildBtwSystemPrompt({
      mode: thread.mode,
      workdir: session.workdir,
      toolNames: [...tools.keys()],
      now: config.now(),
      ...(mainSnapshot.length > 0 ? { mainSnapshot } : {}),
    });

    const btwHistory: Message[] = storage.listBtwMessages(threadId).map((m) => ({
      id: m.id,
      sessionId: threadId,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      usage: m.usage,
    }));
    const systemTokens = estimateTokens(system);
    const historyBudget = Math.max(
      Math.floor(config.maxContextTokens * 0.25),
      config.maxContextTokens - systemTokens,
    );
    const messages = buildProviderMessages(btwHistory, historyBudget);

    const request: ProviderRequest = {
      system,
      model: config.model,
      messages,
      tools: toToolSchemas(tools),
      maxTokens: config.maxTokens,
    };

    const assistantId = newId();
    let text = "";
    const calls: PendingToolCall[] = [];
    let usage: Usage | null = null;
    let aborted = false;

    let emitted = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        for await (const event of provider.stream(request, apiKey, abort.signal)) {
          emitted = true;
          if (event.type === "text_delta") {
            text += event.text;
            emit("btw.message.delta", {
              sessionId,
              threadId,
              messageId: assistantId,
              delta: event.text,
            });
          } else if (event.type === "tool_call") {
            calls.push({ callId: event.callId, name: event.name, input: event.input });
          } else if (event.type === "message_done") {
            usage = event.usage;
          }
        }
        break;
      } catch (err) {
        if (abort.signal.aborted) {
          aborted = true;
          break;
        }
        if (attempt < MAX_PROVIDER_RETRIES && !emitted && isRetryableProviderError(err)) {
          const delayMs = PROVIDER_RETRY_BASE_MS * 2 ** attempt;
          emit("log", {
            level: "warn",
            message: `Provider error in BTW; retrying in ${delayMs}ms (attempt ${attempt + 2}/${MAX_PROVIDER_RETRIES + 1}): ${errorMessage(err)}`,
          });
          await abortableDelay(delayMs, abort.signal);
          if (abort.signal.aborted) {
            aborted = true;
            break;
          }
          this.recordMetric(sessionId, "retries");
          continue;
        }
        throw err;
      }
    }

    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: "text", text });
    if (!aborted) {
      for (const call of calls) {
        blocks.push({
          type: "tool_call",
          callId: call.callId,
          name: call.name,
          input: call.input,
        });
      }
    }
    if (blocks.length > 0) {
      const message: BtwMessage = {
        id: assistantId,
        threadId,
        role: "assistant",
        content: blocks,
        createdAt: config.now(),
        usage,
      };
      storage.appendBtwMessage(message);
      emit("btw.message.completed", { sessionId, threadId, message });
    }

    if (usage) {
      this.recordUsage(sessionId, usage);
    }

    return aborted ? null : { calls };
  }

  private async runBtwToolCalls(
    session: Session,
    thread: BtwThread,
    abort: AbortController,
    permissions: PermissionEngine,
    calls: PendingToolCall[],
  ): Promise<void> {
    const { storage, emit } = this.ctx;
    const config = this.ctx.getConfig();
    const sessionId = session.id;
    const threadId = thread.id;
    const tools = selectBtwTools(
      thread.mode,
      this.ctx.getTools(sessionId),
      this.ctx.getBaseNativeTools(),
    );
    const results: ToolResultBlock[] = [];

    for (const call of calls) {
      if (abort.signal.aborted) {
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: "Tool call aborted by user.",
          isError: true,
        });
        continue;
      }

      const info: ToolCallInfo = {
        callId: call.callId,
        sessionId,
        name: call.name,
        input: call.input,
        state: "pending",
        result: null,
        isError: false,
        durationMs: null,
      };
      const emitCall = () =>
        emit("btw.toolcall.updated", { sessionId, threadId, call: { ...info } });
      emitCall();

      const input =
        call.input != null && typeof call.input === "object"
          ? (call.input as Record<string, unknown>)
          : {};

      if (thread.mode === "ask" && !READ_ONLY_BTW_TOOLS.has(call.name)) {
        info.state = "denied";
        info.isError = true;
        info.result = "Read-only BTW (/btw:ask) cannot write files or execute shell commands.";
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: info.result,
          isError: true,
        });
        continue;
      }

      const tool = tools.get(call.name);
      if (!tool) {
        info.state = "failed";
        info.isError = true;
        info.result = `Unknown tool: ${call.name}`;
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: info.result,
          isError: true,
        });
        continue;
      }

      let effect = permissions.decide(call.name, input);
      if (effect === "ask" && config.permissionMode === "auto") {
        effect = "allow";
      }
      if (effect === "ask") {
        const decision = await this.requestPermission(sessionId, call, threadId);
        effect = decision.effect;
        if (decision.remember) {
          const rule = buildRememberRule(call.name, input, decision.effect, config.now());
          storage.addRule(rule, config.now());
          permissions = new PermissionEngine(storage.listRules());
        }
      }
      if (effect === "deny") {
        info.state = "denied";
        info.isError = true;
        info.result = "Permission denied by the user or a permission rule.";
        emitCall();
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: "The user or a permission rule denied this tool call.",
          isError: true,
        });
        continue;
      }

      info.state = "running";
      emitCall();
      const startedAt = Date.now();
      try {
        const result = await tool.execute(input, {
          workdir: session.workdir,
          signal: abort.signal,
        });
        info.state = result.isError ? "failed" : "done";
        info.isError = result.isError;
        info.result = truncate(result.content, config.toolCardCap);
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: truncate(result.content, config.toolResultCap),
          isError: result.isError,
        });
      } catch (err) {
        info.state = "failed";
        info.isError = true;
        info.result = errorMessage(err);
        results.push({
          type: "tool_result",
          callId: call.callId,
          content: `Tool execution failed: ${errorMessage(err)}`,
          isError: true,
        });
      }
      info.durationMs = Date.now() - startedAt;
      emitCall();
    }

    if (results.length > 0 && storage.getBtwThread(threadId)) {
      const message: BtwMessage = {
        id: newId(),
        threadId,
        role: "user",
        content: results,
        createdAt: config.now(),
        usage: null,
      };
      storage.appendBtwMessage(message);
    }
  }

  private async requestPermission(
    sessionId: string,
    call: PendingToolCall,
    threadId?: string,
  ): Promise<PermissionDecision> {
    const requestId = newId();
    const request: PermissionRequest = {
      requestId,
      sessionId,
      call: { callId: call.callId, name: call.name, input: call.input },
    };
    return new Promise<PermissionDecision>((resolve) => {
      this.recordMetric(sessionId, "permission_prompts");
      const wrapped = (decision: PermissionDecision) => {
        this.pendingPermissions.delete(requestId);
        resolve(decision);
      };
      this.pendingPermissions.set(requestId, {
        sessionId,
        ...(threadId !== undefined ? { threadId } : {}),
        request,
        resolve: wrapped,
      });
      this.ctx.emit("permission.requested", { request });
    });
  }
}

const MAX_PROVIDER_RETRIES = 2;
const PROVIDER_RETRY_BASE_MS = 500;
const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const RETRYABLE_ERROR_TEXT = [
  "rate limit",
  "too many requests",
  "overloaded",
  "temporarily unavailable",
  "timeout",
  "timed out",
  "econnreset",
  "econnrefused",
  "enotfound",
  "eai_again",
  "network error",
  "fetch failed",
  "socket hang up",
];

function isRetryableProviderError(err: unknown): boolean {
  const record =
    err !== null && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
  const status = Number(record?.["status"] ?? record?.["statusCode"] ?? 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  const code = String(record?.["code"] ?? "").toUpperCase();
  if (RETRYABLE_ERROR_CODES.has(code)) return true;
  const message = errorMessage(err).toLowerCase();
  return RETRYABLE_ERROR_TEXT.some((needle) => message.includes(needle));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function compactBlocks(content: ContentBlock[]): ContentBlock[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: truncate(block.text, 8_000) };
    if (block.type === "tool_result") {
      return { ...block, content: truncate(block.content, 2_000) };
    }
    return block;
  });
}
