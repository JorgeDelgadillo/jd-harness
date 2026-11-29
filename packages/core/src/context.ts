import type { ContentBlock, ContextCategoryMetrics, ContextReport, Message } from "@jd/contracts";
import type { ProviderMessage, ToolSchema } from "@jd/providers";
import type { Tool } from "./types";

const MESSAGE_OVERHEAD_TOKENS = 8;

/**
 * Consistent character-based token estimator (~4 chars/token) used across
 * compaction planning, message budgeting, and per-request context reports.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateToolSchemaMetrics(schema: ToolSchema): { tokens: number; chars: number } {
  const serialized = JSON.stringify({
    name: schema.name,
    description: schema.description,
    input_schema: schema.input_schema,
  });
  return { tokens: estimateTokens(serialized), chars: serialized.length };
}

function blockMetrics(block: ContentBlock): { tokens: number; chars: number } {
  switch (block.type) {
    case "text":
      return { tokens: estimateTokens(block.text), chars: block.text.length };
    case "tool_call": {
      const inputJson = JSON.stringify(block.input ?? {});
      return {
        tokens: estimateTokens(inputJson) + estimateTokens(block.name),
        chars: inputJson.length + block.name.length,
      };
    }
    case "tool_result":
      return { tokens: estimateTokens(block.content), chars: block.content.length };
  }
}

function messageTokens(message: ProviderMessage): number {
  let total = MESSAGE_OVERHEAD_TOKENS;
  for (const block of message.content) total += blockMetrics(block).tokens;
  return total;
}

function totalTokens(messages: ProviderMessage[]): number {
  let total = 0;
  for (const message of messages) total += messageTokens(message);
  return total;
}

export function historyTokenCount(history: Message[]): number {
  return totalTokens(history.map((message) => ({ role: message.role, content: message.content })));
}

export interface CompactionPlan {
  needed: boolean;
  /** Messages to replace with a running summary. */
  head: Message[];
  /** Messages kept verbatim. */
  tail: Message[];
}

/**
 * Decide what to compact when a session approaches the context window.
 * Compaction triggers above 80% and leaves a tail of roughly 35% of the
 * window. The cut is moved back to a user-text boundary so the tail never
 * starts with an orphaned tool result.
 */
export function splitForCompaction(history: Message[], maxContextTokens: number): CompactionPlan {
  if (historyTokenCount(history) <= maxContextTokens * 0.8) {
    return { needed: false, head: [], tail: history };
  }

  const tailTarget = maxContextTokens * 0.35;
  let tailTokens = 0;
  let cut = history.length;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message) continue;
    tailTokens += messageTokens({ role: message.role, content: message.content });
    if (tailTokens > tailTarget) {
      cut = index + 1;
      break;
    }
  }

  // Move back to a user message that carries text (not only tool results).
  while (cut > 0) {
    const first = history[cut];
    if (
      first &&
      first.role === "user" &&
      !(first.content.length > 0 && first.content.every((block) => block.type === "tool_result"))
    ) {
      break;
    }
    cut -= 1;
  }

  if (cut <= 0 || cut >= history.length) {
    return { needed: false, head: [], tail: history };
  }

  return {
    needed: true,
    head: history.slice(0, cut),
    tail: history.slice(cut),
  };
}

/**
 * Maps stored history to provider messages. Oldest messages are dropped
 * first when the window cap is exceeded; tool results were already
 * truncated at execution time, so stored history is the source of
 * truth and is never rewritten (compaction lands in Phase 2).
 */
export function buildProviderMessages(
  history: Message[],
  maxContextTokens: number,
): ProviderMessage[] {
  const messages: ProviderMessage[] = history.map((m) => ({ role: m.role, content: m.content }));

  while (messages.length > 1 && totalTokens(messages) > maxContextTokens) {
    messages.shift();
  }

  // The provider requires the first message to be user-role and never
  // an orphaned tool_result (its assistant tool_use was just dropped).
  while (messages.length > 1 && startsInvalid(messages[0])) {
    messages.shift();
  }

  return messages;
}

function startsInvalid(message: ProviderMessage | undefined): boolean {
  if (!message || message.role !== "user") return true;
  const first = message.content[0];
  return first !== undefined && first.type === "tool_result";
}

export function buildSystemPrompt(workdir: string, toolNames: string[], now: string): string {
  return [
    "You are jd-harness, a personal AI coding and assistant agent.",
    "",
    `Workspace directory: ${workdir}`,
    `Current date: ${now}`,
    `Platform: ${process.platform}`,
    "",
    "Rules:",
    "- Inspect files with tools before making claims about them; never guess file contents.",
    "- Make minimal, focused edits.",
    "- After using tools, briefly report what you did.",
    "- If a request is ambiguous or destructive, ask before acting.",
    `- Available tools: ${toolNames.join(", ")}.`,
  ].join("\n");
}

export function toToolSchemas(tools: Map<string, Tool>): ToolSchema[] {
  const schemas: ToolSchema[] = [];
  for (const tool of tools.values()) {
    schemas.push({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    });
  }
  return schemas;
}

export interface ContextReportInput {
  sessionId: string;
  step: number;
  model: string;
  maxContextTokens: number;
  system: string;
  tools: ToolSchema[];
  nativeToolNames: ReadonlySet<string>;
  messages: ProviderMessage[];
  /** Number of leading messages in `messages` that represent retrieved task state / summaries. */
  taskStateMessageCount?: number;
  /** Active skill payloads included in the request (populated in Phase 3). */
  activeSkills?: string[];
  /** Additional retrieved task-state payloads outside `messages` (populated in Phase 4). */
  extraTaskState?: string[];
}

function emptyCategory(): ContextCategoryMetrics {
  return { tokens: 0, chars: 0, count: 0 };
}

/**
 * Measure every Native provider request by independent context category
 * without altering the request payload.
 */
export function buildContextReport(input: ContextReportInput): ContextReport {
  const systemInstructions: ContextCategoryMetrics =
    input.system.length > 0
      ? { tokens: estimateTokens(input.system), chars: input.system.length, count: 1 }
      : emptyCategory();

  const nativeSchemas = emptyCategory();
  const mcpSchemas = emptyCategory();
  const nativeTools: string[] = [];
  const mcpTools: string[] = [];

  for (const schema of input.tools) {
    const metrics = estimateToolSchemaMetrics(schema);
    if (input.nativeToolNames.has(schema.name)) {
      nativeSchemas.tokens += metrics.tokens;
      nativeSchemas.chars += metrics.chars;
      nativeSchemas.count += 1;
      nativeTools.push(schema.name);
    } else {
      mcpSchemas.tokens += metrics.tokens;
      mcpSchemas.chars += metrics.chars;
      mcpSchemas.count += 1;
      mcpTools.push(schema.name);
    }
  }

  const activeSkills = emptyCategory();
  for (const skill of input.activeSkills ?? []) {
    activeSkills.tokens += estimateTokens(skill);
    activeSkills.chars += skill.length;
    activeSkills.count += 1;
  }

  const history = emptyCategory();
  const toolResults = emptyCategory();
  const retrievedTaskState = emptyCategory();

  const taskStateCount = Math.min(input.taskStateMessageCount ?? 0, input.messages.length);
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index];
    if (!message) continue;

    if (index < taskStateCount) {
      retrievedTaskState.tokens += MESSAGE_OVERHEAD_TOKENS;
      retrievedTaskState.count += 1;
      for (const block of message.content) {
        const metrics = blockMetrics(block);
        retrievedTaskState.tokens += metrics.tokens;
        retrievedTaskState.chars += metrics.chars;
      }
      continue;
    }

    const onlyToolResults =
      message.content.length > 0 && message.content.every((block) => block.type === "tool_result");
    if (onlyToolResults) {
      toolResults.tokens += MESSAGE_OVERHEAD_TOKENS;
    } else {
      history.tokens += MESSAGE_OVERHEAD_TOKENS;
      history.count += 1;
    }

    for (const block of message.content) {
      const metrics = blockMetrics(block);
      if (block.type === "tool_result") {
        toolResults.tokens += metrics.tokens;
        toolResults.chars += metrics.chars;
        toolResults.count += 1;
      } else {
        history.tokens += metrics.tokens;
        history.chars += metrics.chars;
      }
    }
  }

  for (const stateText of input.extraTaskState ?? []) {
    retrievedTaskState.tokens += estimateTokens(stateText);
    retrievedTaskState.chars += stateText.length;
    retrievedTaskState.count += 1;
  }

  const categories = {
    systemInstructions,
    nativeSchemas,
    mcpSchemas,
    activeSkills,
    history,
    toolResults,
    retrievedTaskState,
  };

  const totalTokens =
    systemInstructions.tokens +
    nativeSchemas.tokens +
    mcpSchemas.tokens +
    activeSkills.tokens +
    history.tokens +
    toolResults.tokens +
    retrievedTaskState.tokens;

  return {
    sessionId: input.sessionId,
    step: input.step,
    model: input.model,
    maxContextTokens: input.maxContextTokens,
    totalTokens,
    categories,
    nativeTools,
    mcpTools,
  };
}

/** One-line development log representation of a ContextReport. */
export function formatContextReport(report: ContextReport): string {
  const c = report.categories;
  return (
    `[context] step=${report.step} total=${report.totalTokens}t/${report.maxContextTokens}t ` +
    `(system=${c.systemInstructions.tokens}t, ` +
    `native=${c.nativeSchemas.tokens}t[${c.nativeSchemas.count}], ` +
    `mcp=${c.mcpSchemas.tokens}t[${c.mcpSchemas.count}], ` +
    `skills=${c.activeSkills.tokens}t[${c.activeSkills.count}], ` +
    `history=${c.history.tokens}t[${c.history.count}], ` +
    `tool_results=${c.toolResults.tokens}t[${c.toolResults.count}], ` +
    `task_state=${c.retrievedTaskState.tokens}t[${c.retrievedTaskState.count}])`
  );
}
