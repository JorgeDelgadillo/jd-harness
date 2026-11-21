import { readdirSync, readFileSync, type Dirent } from "node:fs";
import path from "node:path";
import { resolveWithin, sessionRoot } from "../paths";
import type { Tool } from "../types";
import { asString, errorMessage, positiveInt, truncate } from "../util";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".cache"]);
const MAX_FILES = 5_000;
const MAX_MATCHES = 200;
const MAX_LINE_DISPLAY = 240;

function walkFiles(root: string, cap = MAX_FILES): string[] {
  const out: string[] = [];
  const queue: string[] = [root];
  while (queue.length > 0 && out.length < cap) {
    const dir = queue.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= cap) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) queue.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

export const grepTool: Tool = {
  name: "grep",
  description:
    "Search file contents under a directory with a regex or a literal string. Returns matches as `path:line:text`, capped at 200 results. Skips node_modules, .git, and build output.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "Regex (or literal when literal: true) to search for.",
      },
      path: { type: "string", description: "Directory or file to search (default: workdir)." },
      caseSensitive: { type: "boolean", description: "Default false." },
      literal: {
        type: "boolean",
        description: "Treat pattern as a literal string (default false).",
      },
    },
    required: ["pattern"],
  },
  async execute(input, ctx) {
    let root: string;
    try {
      root = resolveWithin(sessionRoot(ctx.workdir), asString(input["path"]) || ".");
    } catch (err) {
      return { content: `grep failed: ${errorMessage(err)}`, isError: true };
    }
    const pattern = asString(input["pattern"]);
    const caseSensitive = input["caseSensitive"] === true;
    const literal = input["literal"] === true;

    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (err) {
      return { content: `grep failed: invalid pattern: ${errorMessage(err)}`, isError: true };
    }

    const needle = literal ? pattern : null;
    const matches: string[] = [];
    let scanned = 0;
    try {
      const files = walkFiles(root, positiveInt(input["limit"], MAX_FILES));
      for (const file of files) {
        if (matches.length >= MAX_MATCHES) break;
        let raw: string;
        try {
          raw = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        if (raw.includes("\u0000")) continue; // binary
        scanned += 1;
        const rel = path.relative(ctx.workdir, file);
        const lines = raw.split("\n");
        for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
          const line = lines[i] ?? "";
          const hit = needle !== null ? line.includes(needle) : matcher.test(line);
          if (hit) {
            matches.push(`${rel}:${i + 1}:${truncate(line, MAX_LINE_DISPLAY)}`);
          }
        }
      }
    } catch (err) {
      return { content: `grep failed: ${errorMessage(err)}`, isError: true };
    }

    if (matches.length === 0) {
      return {
        content: `No matches for ${literal ? JSON.stringify(pattern) : `/${pattern}/`} under ${root} (${scanned} files scanned)`,
        isError: false,
      };
    }
    return { content: truncate(matches.join("\n"), 30_000), isError: false };
  },
};

export const globTool: Tool = {
  name: "glob",
  description:
    "Find files matching a glob pattern (supports **, *, ?) under a directory. Returns paths relative to the workdir.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, e.g. `src/**/*.ts`." },
      path: { type: "string", description: "Directory to search (default: workdir)." },
    },
    required: ["pattern"],
  },
  async execute(input, ctx) {
    let root: string;
    try {
      root = resolveWithin(sessionRoot(ctx.workdir), asString(input["path"]) || ".");
    } catch (err) {
      return { content: `glob failed: ${errorMessage(err)}`, isError: true };
    }
    const pattern = asString(input["pattern"]);
    let matcher: RegExp;
    try {
      matcher = globToRegExp(pattern);
    } catch (err) {
      return { content: `glob failed: invalid pattern: ${errorMessage(err)}`, isError: true };
    }

    const files = walkFiles(root);
    const matched = files
      .map((file) => path.relative(root, file))
      .filter((rel) => matcher.test(rel))
      .slice(0, 500);

    if (matched.length === 0) {
      return { content: `No files matching ${pattern} under ${root}`, isError: false };
    }
    return { content: truncate(matched.join("\n"), 30_000), isError: false };
  },
};

/**
 * Converts a limited glob ("**", "*", "?") into an anchored RegExp.
 * A double-star segment followed by a path separator also matches zero
 * directories, so patterns like "**" + "/*.ts" hit root files too.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += /[a-zA-Z0-9_/-]/.test(ch) ? ch : `\\${ch}`;
    }
  }
  return new RegExp(`^${source}$`);
}
