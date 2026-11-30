import type {
  BtwHandoffMode,
  BtwMessage,
  BtwMode,
  BtwThread,
  Message,
  TaskState,
} from "@jd/contracts";
import { formatTaskStatePrompt, isTaskStateEmpty } from "./continuity";
import type { Tool } from "./types";
import { truncate } from "./util";

/**
 * Tools permitted in read-only `/btw:ask` mode.
 * Mutating file tools (`write_file`, `edit_file`), shell execution (`bash`),
 * network fetch (`web_fetch`), and MCP tools are excluded and hard-denied.
 */
export const READ_ONLY_BTW_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "grep",
  "glob",
  "read_artifact",
]);

const MAX_MAIN_SNAPSHOT_CHARS = 6_000;

export type ParsedBtwCommand =
  | { kind: "open_or_send"; mode: BtwMode; prompt: string }
  | { kind: "handoff"; mode: BtwHandoffMode };

/**
 * Parse `/btw`, `/btw:tangent`, `/btw:ask`, `/btw:summarize`, and `/btw:inject`.
 * Returns null for normal non-BTW messages.
 */
export function parseBtwCommand(raw: string): ParsedBtwCommand | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/btw")) return null;
  const match = /^\/btw(?::(tangent|ask|summarize|inject))?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const sub = (match[1] ?? "").toLowerCase();
  const rest = (match[2] ?? "").trim();
  if (sub === "summarize") return { kind: "handoff", mode: "summarize" };
  if (sub === "inject") return { kind: "handoff", mode: "inject" };
  if (sub === "tangent") return { kind: "open_or_send", mode: "tangent", prompt: rest };
  if (sub === "ask") return { kind: "open_or_send", mode: "ask", prompt: rest };
  return { kind: "open_or_send", mode: "aside", prompt: rest };
}

/**
 * Filter the disclosed tool set according to BTW mode:
 * - `aside`: full session tool set (permission-gated)
 * - `tangent`: base native tools only (no main-session MCP tools or artifacts)
 * - `ask`: strictly read-only native tools (no writes, edits, shell, or MCP)
 */
export function selectBtwTools(
  mode: BtwMode,
  sessionTools: Map<string, Tool>,
  baseNativeTools: Map<string, Tool>,
): Map<string, Tool> {
  if (mode === "aside") {
    return new Map(sessionTools);
  }
  if (mode === "tangent") {
    return new Map(baseNativeTools);
  }
  const readOnly = new Map<string, Tool>();
  for (const [name, tool] of sessionTools) {
    if (READ_ONLY_BTW_TOOLS.has(name)) {
      readOnly.set(name, tool);
    }
  }
  return readOnly;
}

/**
 * Build a bounded, read-only snapshot of the main session for context-aware
 * BTW modes (`aside` and `ask`). Never called for `tangent`.
 */
export function buildMainSessionSnapshot(input: {
  messages: Message[];
  taskState: TaskState | null;
  summary: string | null;
  maxChars?: number;
}): string {
  const maxChars = input.maxChars ?? MAX_MAIN_SNAPSHOT_CHARS;
  const sections: string[] = [];

  if (input.taskState && !isTaskStateEmpty(input.taskState)) {
    sections.push(formatTaskStatePrompt(input.taskState));
  }

  if (input.summary && input.summary.trim().length > 0) {
    sections.push(`Main session summary:\n${input.summary.trim()}`);
  }

  const recentLines: string[] = [];
  for (const msg of input.messages.slice(-10)) {
    const text = msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text.trim())
      .filter((t) => t.length > 0)
      .join("\n");
    if (text.length === 0) continue;
    recentLines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${truncate(text, 800)}`);
  }
  if (recentLines.length > 0) {
    sections.push(`Recent main session messages (read-only snapshot):\n${recentLines.join("\n")}`);
  }

  if (sections.length === 0) return "";
  return truncate(sections.join("\n\n"), maxChars);
}

/**
 * Build the system prompt for a BTW turn.
 * `tangent` receives zero main-session content by design.
 */
export function buildBtwSystemPrompt(input: {
  mode: BtwMode;
  workdir: string;
  toolNames: string[];
  now: string;
  mainSnapshot?: string;
}): string {
  const toolList = input.toolNames.length > 0 ? input.toolNames.join(", ") : "none";
  const baseLines = [
    "You are jd-harness running an isolated BTW side conversation.",
    `Working directory: ${input.workdir}`,
    `Current date: ${input.now.slice(0, 10)}`,
    `Available tools: ${toolList}`,
    "This side conversation is isolated from the main session transcript. Nothing you say here enters the main session unless the user explicitly runs /btw:summarize or /btw:inject.",
  ];

  if (input.mode === "tangent") {
    baseLines.push(
      "Mode: tangent (contextless). You have no main-session context; answer independently.",
    );
    return baseLines.join("\n");
  }

  if (input.mode === "ask") {
    baseLines.push(
      "Mode: ask (read-only). You cannot write files, edit files, or execute shell commands. Only read-only inspection is allowed.",
    );
  } else {
    baseLines.push(
      "Mode: aside (context-aware). Use the read-only snapshot of the main session below for background context.",
    );
  }

  if (input.mainSnapshot && input.mainSnapshot.trim().length > 0) {
    return `${baseLines.join("\n")}\n\n${input.mainSnapshot.trim()}`;
  }
  return baseLines.join("\n");
}

/**
 * Render a BTW transcript into plain text for summarization or exact injection,
 * preserving text, tool calls, and tool results.
 */
export function formatBtwTranscript(messages: BtwMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block.type === "text" && block.text.trim().length > 0) {
        parts.push(block.text.trim());
      } else if (block.type === "tool_call") {
        parts.push(`[Tool call ${block.name} (${block.callId})]: ${JSON.stringify(block.input)}`);
      } else if (block.type === "tool_result") {
        const status = block.isError ? " ERROR" : "";
        parts.push(`[Tool result (${block.callId})${status}]: ${block.content}`);
      }
    }
    if (parts.length === 0) continue;
    lines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${parts.join("\n")}`);
  }
  return lines.join("\n\n");
}

export function formatBtwInjectHandoff(thread: BtwThread, messages: BtwMessage[]): string {
  const label = thread.title.trim() || `BTW (${thread.mode})`;
  const body = formatBtwTranscript(messages);
  return `[BTW Full Discussion — ${label}]\n\n${body}`;
}

export function formatBtwSummaryHandoff(thread: BtwThread, summary: string): string {
  const label = thread.title.trim() || `BTW (${thread.mode})`;
  return `[BTW Summary — ${label}]\n\n${summary.trim()}`;
}
