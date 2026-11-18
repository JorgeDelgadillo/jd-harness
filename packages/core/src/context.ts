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

/**
 * Maps stored history to provider messages. Oldest messages are dropped
 * first when the window cap is exceeded; tool results were already
 * truncated at execution time, so stored history is the source of
 * truth and is never rewritten (compaction lands in Phase 2).
 */
export function buildProviderMessages(history: Message[], maxContextTokens: number): ProviderMessage[] {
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
