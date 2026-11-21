import type { ContentBlock, Message } from "@jd/contracts";
import type { ProviderMessage, ToolSchema } from "@jd/providers";
import type { Tool } from "./types";

/**
 * Rough token estimate: ~4 characters per token. Exact counting is a
 * Phase 2 refinement; this only decides what gets dropped.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function blockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTokens(block.text);
    case "tool_call":
      return estimateTokens(JSON.stringify(block.input ?? {})) + estimateTokens(block.name);
    case "tool_result":
      return estimateTokens(block.content);
  }
}

function messageTokens(message: ProviderMessage): number {
  let total = 8; // per-message overhead
  for (const block of message.content) total += blockTokens(block);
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
