import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

export function newId(): string {
  return randomUUID();
}

/** Open an http(s) URL in the user's default browser (best effort). */
export function openExternalUrl(url: string): void {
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
      // The UI also shows the URL as a fallback.
    });
    child.unref();
  } catch {
    // best effort
  }
}

export function truncate(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n…[truncated ${text.length - cap} chars]`;
}

export function firstLine(text: string, cap = 60): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Positive integer from loosely typed tool input, with a fallback. */
export function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
