import type { BtwHandoffMode, BtwMode } from "@jd/contracts";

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
