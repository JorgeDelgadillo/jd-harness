import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message, Session } from "@jd/contracts";
import {
  blocksText,
  exportSessionToWorkdir,
  listWorkspaceFiles,
  readWorkspaceFile,
  snippetAround,
} from "./workspace";

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "jd-workspace-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace helpers", () => {
  it("lists directories before files and hides .git and node_modules", () => {
    const dir = makeWorkdir();
    mkdirSync(path.join(dir, ".git"));
    mkdirSync(path.join(dir, "node_modules"));
    mkdirSync(path.join(dir, "src"));
    mkdirSync(path.join(dir, "docs"));
    writeFileSync(path.join(dir, "b.txt"), "hello");
    writeFileSync(path.join(dir, "a.txt"), "hi");

    const { entries } = listWorkspaceFiles(dir);
    expect(entries.map((entry) => [entry.type, entry.name])).toEqual([
      ["directory", "docs"],
      ["directory", "src"],
      ["file", "a.txt"],
      ["file", "b.txt"],
    ]);
    expect(entries.find((entry) => entry.name === "a.txt")?.size).toBe(2);
  });

  it("reads text, flags binaries, truncates large files, and blocks traversal", () => {
    const dir = makeWorkdir();
    writeFileSync(path.join(dir, "note.txt"), "hello world");
    writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(path.join(dir, "big.txt"), "x".repeat(300_000));

    expect(readWorkspaceFile(dir, "note.txt")).toEqual({
      path: "note.txt",
      content: "hello world",
      truncated: false,
      binary: false,
    });

    expect(readWorkspaceFile(dir, "bin.dat")).toEqual({
      path: "bin.dat",
      content: "",
      truncated: false,
      binary: true,
    });

    const big = readWorkspaceFile(dir, "big.txt");
    expect(big.truncated).toBe(true);
    expect(big.binary).toBe(false);
    expect(big.content.length).toBe(256_000);

    expect(() => readWorkspaceFile(dir, "../outside.txt")).toThrow();
  });

  it("exports sessions as Markdown and JSON into the workdir", () => {
    const dir = makeWorkdir();
    const session: Session = {
      id: "sess-1",
      projectId: "project-1",
      title: "Refactor check",
      workdir: dir,
      backend: "native",
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z",
    };
    const messages: Message[] = [
      {
        id: "m1",
        sessionId: "sess-1",
        role: "user",
        content: [{ type: "text", text: "List files" }],
        createdAt: "2026-11-24T00:00:01.000Z",
        usage: null,
      },
      {
        id: "m2",
        sessionId: "sess-1",
        role: "assistant",
        content: [
          { type: "text", text: "Checking now." },
          { type: "tool_call", callId: "c1", name: "glob", input: { pattern: "*.ts" } },
        ],
        createdAt: "2026-11-24T00:00:02.000Z",
        usage: { inputTokens: 10, outputTokens: 20 },
      },
      {
        id: "m3",
        sessionId: "sess-1",
        role: "user",
        content: [{ type: "tool_result", callId: "c1", content: "index.ts", isError: false }],
        createdAt: "2026-11-24T00:00:03.000Z",
        usage: null,
      },
    ];

    const md = exportSessionToWorkdir(session, messages, "markdown", "2026-11-24T00:01:00.000Z");
    const mdText = readFileSync(md.path, "utf8");
    expect(mdText).toContain("# Refactor check");
    expect(mdText).toContain("**Tool call:** `glob`");
    expect(mdText).toContain("index.ts");
    expect(mdText).toContain("10 input / 20 output tokens");

    const json = exportSessionToWorkdir(session, messages, "json", "2026-11-24T00:01:00.000Z");
    const parsed = JSON.parse(readFileSync(json.path, "utf8")) as {
      session: Session;
      messages: Message[];
    };
    expect(parsed.session.id).toBe("sess-1");
    expect(parsed.messages).toHaveLength(3);
  });

  it("extracts searchable block text and query-centered snippets", () => {
    const text = blocksText([
      { type: "text", text: "Intro" },
      { type: "tool_call", callId: "c1", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_result", callId: "c1", content: "export const x = 1;", isError: false },
    ]);
    expect(text).toContain("Intro");
    expect(text).toContain("read_file");
    expect(text).toContain("export const x = 1;");

    const longText = `${"a".repeat(120)} targetPhrase ${"b".repeat(120)}`;
    const snippet = snippetAround(longText, "targetphrase", 20);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("targetPhrase");
  });
});
