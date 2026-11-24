import { closeSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  ContentBlock,
  FileContent,
  FileEntry,
  GitDiff,
  GitStatus,
  Message,
  Session,
  SessionExportFormat,
  ToolResultBlock,
} from "@jd/contracts";
import { parseGitStatus, runGit } from "./git";
import { resolveWithin, sessionRoot } from "./paths";
import { EngineError } from "./types";
import { errorMessage } from "./util";

const HIDDEN_ENTRIES = new Set([".git", "node_modules"]);
const MAX_FILE_BYTES = 256_000;
const MAX_DIFF_BYTES = 1_000_000;

export function listWorkspaceFiles(
  workdir: string,
  relativePath?: string,
): { entries: FileEntry[] } {
  const root = sessionRoot(workdir);
  const target = resolveWithin(root, relativePath ?? "");
  let stats;
  try {
    stats = statSync(target);
  } catch (err) {
    throw new EngineError("unknown_path", errorMessage(err));
  }
  if (!stats.isDirectory()) {
    throw new EngineError("not_a_directory", `${relativePath ?? "."} is not a directory`);
  }

  const entries = readdirSync(target, { withFileTypes: true })
    .filter((entry) => !HIDDEN_ENTRIES.has(entry.name))
    .map((entry): FileEntry => {
      const full = path.join(target, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDirectory = statSync(full).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      let size: number | null = null;
      if (!isDirectory) {
        try {
          size = statSync(full).size;
        } catch {
          size = null;
        }
      }
      return {
        name: entry.name,
        path: relative,
        type: isDirectory ? "directory" : "file",
        size,
      };
    })
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  return { entries };
}

export function readWorkspaceFile(workdir: string, relativePath: string): FileContent {
  const root = sessionRoot(workdir);
  const target = resolveWithin(root, relativePath);
  let stats;
  try {
    stats = statSync(target);
  } catch (err) {
    throw new EngineError("unknown_path", errorMessage(err));
  }
  if (!stats.isFile()) {
    throw new EngineError("not_a_file", `${relativePath} is not a file`);
  }

  const length = Math.min(stats.size, MAX_FILE_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(target, "r");
  try {
    readSync(fd, buffer, 0, length, 0);
  } finally {
    closeSync(fd);
  }
  const binary = buffer.includes(0);
  return {
    path: path.relative(root, target).split(path.sep).join("/"),
    content: binary ? "" : buffer.toString("utf8"),
    truncated: stats.size > MAX_FILE_BYTES,
    binary,
  };
}

export async function getWorkspaceGitStatus(workdir: string): Promise<{ status: GitStatus }> {
  try {
    const check = await runGit(workdir, ["rev-parse", "--is-inside-work-tree"]);
    if (check.code !== 0 || check.stdout.trim() !== "true") {
      return {
        status: { available: true, isRepo: false, branch: null, files: [], error: null },
      };
    }
    const result = await runGit(workdir, [
      "status",
      "--porcelain=v1",
      "-b",
      "--untracked-files=all",
    ]);
    if (result.code !== 0) {
      return {
        status: {
          available: true,
          isRepo: true,
          branch: null,
          files: [],
          error: result.stderr.trim() || "git status failed",
        },
      };
    }
    return { status: parseGitStatus(result.stdout) };
  } catch (err) {
    return {
      status: {
        available: false,
        isRepo: false,
        branch: null,
        files: [],
        error: errorMessage(err),
      },
    };
  }
}

export async function getWorkspaceGitDiff(
  workdir: string,
  relativePath: string,
  staged: boolean,
): Promise<GitDiff> {
  // Keep git pathspecs confined to the session workdir.
  resolveWithin(sessionRoot(workdir), relativePath);
  const { status } = await getWorkspaceGitStatus(workdir);
  if (!status.available) {
    throw new EngineError("git_unavailable", status.error ?? "git is not available");
  }
  if (!status.isRepo) {
    throw new EngineError("not_a_git_repo", "The session workdir is not a git repository");
  }

  const file = status.files.find((entry) => entry.path === relativePath);
  const args = file?.untracked
    ? ["diff", "--no-index", "--no-color", "--", "/dev/null", relativePath]
    : staged
      ? ["diff", "--cached", "--no-color", "--", relativePath]
      : ["diff", "--no-color", "--", relativePath];

  const result = await runGit(workdir, args);
  // git diff --no-index exits 1 when the files differ; anything above is a
  // real failure.
  if (result.code > 1) {
    throw new EngineError("git_diff_failed", result.stderr.trim() || "git diff failed");
  }
  const truncated = result.stdout.length > MAX_DIFF_BYTES;
  return {
    path: relativePath,
    diff: truncated ? result.stdout.slice(0, MAX_DIFF_BYTES) : result.stdout,
    staged,
    truncated,
  };
}

export function exportSessionToWorkdir(
  session: Session,
  messages: Message[],
  format: SessionExportFormat,
  exportedAt: string,
): { path: string } {
  const content =
    format === "json"
      ? `${JSON.stringify({ session, exportedAt, messages }, null, 2)}\n`
      : renderMarkdown(session, messages);
  const extension = format === "json" ? "json" : "md";
  const target = path.join(session.workdir, `jd-harness-${session.id}.${extension}`);
  try {
    writeFileSync(target, content);
  } catch (err) {
    throw new EngineError("export_failed", errorMessage(err));
  }
  return { path: target };
}

export function blocksText(content: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "tool_call") parts.push(`${block.name} ${JSON.stringify(block.input)}`);
    else if (block.type === "tool_result") parts.push(block.content);
  }
  return parts.join("\n");
}

export function snippetAround(text: string, query: string, radius = 90): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1)
    return text
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, radius * 2);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + query.length + radius);
  const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`;
}

function renderMarkdown(session: Session, messages: Message[]): string {
  const results = new Map<string, ToolResultBlock>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result") results.set(block.callId, block);
    }
  }

  const lines: string[] = [
    `# ${session.title || "Untitled session"}`,
    "",
    `- Workdir: \`${session.workdir}\``,
    `- Created: ${session.createdAt}`,
    `- Session: \`${session.id}\``,
    "",
  ];

  for (const message of messages) {
    const blocks = message.content.filter((block) => block.type !== "tool_result");
    if (blocks.length === 0) continue;
    lines.push("---", "", `## ${message.role === "user" ? "User" : "Assistant"}`, "");
    for (const block of blocks) {
      if (block.type === "text") {
        lines.push(block.text, "");
      } else if (block.type === "tool_call") {
        lines.push(`**Tool call:** \`${block.name}\``, "", "```json");
        lines.push(JSON.stringify(block.input, null, 2), "```", "");
        const result = results.get(block.callId);
        if (result) {
          lines.push(
            `**Tool result${result.isError ? " (error)" : ""}:**`,
            "",
            "```",
            result.content,
            "```",
            "",
          );
        }
      }
    }
    if (message.usage) {
      lines.push(
        `_(${message.usage.inputTokens} input / ${message.usage.outputTokens} output tokens)_`,
        "",
      );
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
