import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveWithin } from "../paths";
import type { Tool } from "../types";
import { asString, errorMessage, positiveInt, truncate } from "../util";

const MAX_READ_CHARS = 100_000;
const MAX_LINES = 2_000;
const MAX_FILE_BYTES = 5_000_000;

function resolvePath(input: string, workdir: string): string {
  return resolveWithin(workdir, input);
}

function tooLarge(size: number): string {
  return `file is too large to read (${size} bytes; limit ${MAX_FILE_BYTES})`;
}

export const readFileTool: Tool = {
  name: "read_file",
  description:
    "Read a text file, returning numbered lines (1-based). Use offset/limit to page through large files.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path relative to the workdir (or an absolute path inside it).",
      },
      offset: { type: "number", description: "1-based line to start from (default 1)." },
      limit: { type: "number", description: "Maximum number of lines to return." },
    },
    required: ["path"],
  },
  async execute(input, ctx) {
    let filePath: string;
    try {
      filePath = resolvePath(asString(input["path"]), ctx.workdir);
    } catch (err) {
      return { content: `read_file failed: ${errorMessage(err)}`, isError: true };
    }
    let raw: string;
    try {
      const size = statSync(filePath).size;
      if (size > MAX_FILE_BYTES) {
        return { content: `read_file failed: ${tooLarge(size)}`, isError: true };
      }
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      return { content: `read_file failed: ${errorMessage(err)}`, isError: true };
    }
    const lines = raw.split("\n");
    const offset = positiveInt(input["offset"], 1);
    const limit = positiveInt(input["limit"], MAX_LINES);
    const selected = lines.slice(offset - 1, offset - 1 + limit);
    const body =
      selected.length > 0
        ? selected.map((line, i) => `${String(offset + i).padStart(6, " ")}\t${line}`).join("\n")
        : "(empty file)";
    return { content: truncate(body, MAX_READ_CHARS), isError: false };
  },
};

export const writeFileTool: Tool = {
  name: "write_file",
  description:
    "Create or overwrite a file with the given content. Parent directories are created as needed.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path relative to the workdir (or an absolute path inside it).",
      },
      content: { type: "string", description: "Full file content to write." },
    },
    required: ["path", "content"],
  },
  async execute(input, ctx) {
    let filePath: string;
    try {
      filePath = resolvePath(asString(input["path"]), ctx.workdir);
    } catch (err) {
      return { content: `write_file failed: ${errorMessage(err)}`, isError: true };
    }
    const content = asString(input["content"]);
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
    } catch (err) {
      return { content: `write_file failed: ${errorMessage(err)}`, isError: true };
    }
    return { content: `Wrote ${content.length} bytes to ${filePath}`, isError: false };
  },
};

export const editFileTool: Tool = {
  name: "edit_file",
  description:
    "Replace exact text in a file. Fails if oldString is not found, or appears more than once unless replaceAll is true. Preserve indentation exactly.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "File path relative to the workdir (or an absolute path inside it).",
      },
      oldString: { type: "string", description: "Exact text to replace." },
      newString: { type: "string", description: "Replacement text." },
      replaceAll: { type: "boolean", description: "Replace every occurrence (default false)." },
    },
    required: ["path", "oldString", "newString"],
  },
  async execute(input, ctx) {
    let filePath: string;
    try {
      filePath = resolvePath(asString(input["path"]), ctx.workdir);
    } catch (err) {
      return { content: `edit_file failed: ${errorMessage(err)}`, isError: true };
    }
    const oldString = asString(input["oldString"]);
    const newString = asString(input["newString"]);
    if (oldString.length === 0) {
      return { content: "edit_file failed: oldString must not be empty", isError: true };
    }

    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      return { content: `edit_file failed: ${errorMessage(err)}`, isError: true };
    }

    const count = countOccurrences(raw, oldString);
    if (count === 0) {
      return { content: `edit_file failed: oldString not found in ${filePath}`, isError: true };
    }
    const replaceAll = input["replaceAll"] === true;
    if (count > 1 && !replaceAll) {
      return {
        content: `edit_file failed: oldString appears ${count} times in ${filePath}; add surrounding context or set replaceAll: true`,
        isError: true,
      };
    }

    const updated = replaceAll
      ? raw.split(oldString).join(newString)
      : raw.replace(oldString, newString);
    try {
      writeFileSync(filePath, updated);
    } catch (err) {
      return { content: `edit_file failed: ${errorMessage(err)}`, isError: true };
    }
    const occurrences = count === 1 ? "1 occurrence" : `${count} occurrences`;
    return { content: `Replaced ${occurrences} in ${filePath}`, isError: false };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}
