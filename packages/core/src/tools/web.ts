import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Tool } from "../types";
import { asString, errorMessage, positiveInt, truncate } from "../util";

const MAX_WEB_CHARS = 60_000;
const MAX_WEB_BYTES = 2_000_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

export const webFetchTool: Tool = {
  name: "web_fetch",
  description:
    "Fetch an HTTP(S) URL and return the body as text. HTML pages are stripped to readable text; JSON and plain text are returned as-is. Output is truncated.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Absolute http(s) URL to fetch." },
      timeoutMs: {
        type: "number",
        description: `Request timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`,
      },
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
      response = await fetchPublicUrl(parsed, signal);
    } catch (err) {
      return { content: `web_fetch failed: ${errorMessage(err)}`, isError: true };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("text/") && !contentType.includes("json")) {
      await response.body?.cancel().catch(() => undefined);
      return {
        content: `web_fetch failed: unsupported content-type: ${contentType || "(none)"}`,
        isError: true,
      };
    }

    let body: string;
    try {
      body = await readCappedBody(response, MAX_WEB_BYTES);
    } catch (err) {
      return {
        content: `web_fetch failed while reading body: ${errorMessage(err)}`,
        isError: true,
      };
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

async function fetchPublicUrl(initial: URL, signal: AbortSignal): Promise<Response> {
  let current = initial;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    await assertPublicUrl(current);
    const response = await fetch(current, {
      signal,
      redirect: "manual",
      headers: { "user-agent": "jd-harness/0.1 (personal harness)" },
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    const next = new URL(location, current);
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw new Error(`redirected to unsupported protocol: ${next.protocol}`);
    }
    current = next;
  }
  throw new Error(`too many redirects (limit ${MAX_REDIRECTS})`);
}

/** Refuse loopback, private, link-local, and multicast targets (SSRF). */
async function assertPublicUrl(url: URL): Promise<void> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (hostname.length === 0) throw new Error("URL has no hostname");
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw new Error(`refusing to fetch a private address: ${hostname}`);
    }
    return;
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error(`could not resolve ${hostname}`);
  for (const address of addresses) {
    if (isPrivateAddress(address.address)) {
      throw new Error(`refusing to fetch a private address: ${address.address}`);
    }
  }
}

function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase();
  if (ip.includes(":")) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) return true; // IPv4-mapped: block conservatively
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // unique local
    if (/^fe[89ab]/.test(ip)) return true; // link-local
    if (ip.startsWith("ff")) return true; // multicast
    return false;
  }
  const parts = ip.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

async function readCappedBody(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - bytes;
      if (value.byteLength > remaining) {
        out += decoder.decode(value.subarray(0, Math.max(0, remaining)), { stream: true });
        out += decoder.decode();
        out += "\n…[response truncated by jd-harness]";
        await reader.cancel();
        return out;
      }
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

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
