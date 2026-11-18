import type { Tool } from "../types";
import { asString, errorMessage, positiveInt, truncate } from "../util";

const MAX_WEB_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;

export const webFetchTool: Tool = {
  name: "web_fetch",
  description:
    "Fetch an HTTP(S) URL and return the body as text. HTML pages are stripped to readable text; JSON and plain text are returned as-is. Output is truncated.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Absolute http(s) URL to fetch." },
      timeoutMs: { type: "number", description: `Request timeout in ms (default ${DEFAULT_TIMEOUT_MS}).` },
    },
    required: ["url"],
  },
  async execute(input, ctx) {
    const url = asString(input["url"]);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { content: `web_fetch failed: invalid URL: ${url}`, isError: true };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { content: `web_fetch failed: only http(s) URLs are supported`, isError: true };
    }

    const timeoutMs = positiveInt(input["timeoutMs"], DEFAULT_TIMEOUT_MS);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = ctx.signal.aborted ? ctx.signal : AbortSignal.any([ctx.signal, timeout]);

    let response: Response;
    try {
      response = await fetch(parsed, {
        signal,
        redirect: "follow",
        headers: { "user-agent": "jd-harness/0.1 (personal harness)" },
      });
    } catch (err) {
      return { content: `web_fetch failed: ${errorMessage(err)}`, isError: true };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("text/") && !contentType.includes("json")) {
      return { content: `web_fetch failed: unsupported content-type: ${contentType || "(none)"}`, isError: true };
    }

    let body: string;
    try {
      body = await response.text();
    } catch (err) {
      return { content: `web_fetch failed while reading body: ${errorMessage(err)}`, isError: true };
    }

    if (!response.ok) {
      return {
        content: truncate(`HTTP ${response.status} ${response.statusText}\n${body}`, MAX_WEB_CHARS),
        isError: true,
      };
    }
    const text = contentType.includes("text/html") ? htmlToText(body) : body;
    return { content: truncate(text, MAX_WEB_CHARS), isError: false };
  },
};

/** Best-effort HTML → text for Phase 1; a real reader mode can come later. */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}
