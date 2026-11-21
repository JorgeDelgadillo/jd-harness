import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolContext } from "../types";
import { editFileTool, readFileTool, writeFileTool } from "./files";
import { bashTool } from "./shell";
import { globTool, grepTool } from "./search";

let ctx: ToolContext;
let dir: string;
let outside: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "jd-tools-"));
  outside = mkdtempSync(path.join(tmpdir(), "jd-tools-outside-"));
  ctx = { workdir: dir, signal: new AbortController().signal };
});

afterEach(() => {
  /* tmpdir is cleaned by the OS; nothing to do beyond dropping references */
});

describe("read_file", () => {
  it("returns numbered lines", async () => {
    writeFileSync(path.join(dir, "a.txt"), "hello\nworld");
    const result = await readFileTool.execute({ path: "a.txt" }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("1\thello");
    expect(result.content).toContain("2\tworld");
  });

  it("reports missing files as errors", async () => {
    const result = await readFileTool.execute({ path: "nope.txt" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("read_file failed");
  });

  it("rejects oversized files before reading them into memory", async () => {
    writeFileSync(path.join(dir, "big.txt"), "x".repeat(5_000_001));
    const result = await readFileTool.execute({ path: "big.txt" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("too large");
  });
});

describe("write_file", () => {
  it("creates parent directories", async () => {
    const result = await writeFileTool.execute(
      { path: "nested/dir/file.txt", content: "body" },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(path.join(dir, "nested/dir/file.txt"), "utf8")).toBe("body");
  });
});

describe("edit_file", () => {
  const setup = () => {
    writeFileSync(path.join(dir, "a.txt"), "alpha beta gamma beta");
  };

  it("fails when the text is not found", async () => {
    setup();
    const result = await editFileTool.execute(
      { path: "a.txt", oldString: "zeta", newString: "x" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("not found");
  });

  it("fails on ambiguity without replaceAll", async () => {
    setup();
    const result = await editFileTool.execute(
      { path: "a.txt", oldString: "beta", newString: "BETA" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("appears 2 times");
  });

  it("replaces a unique occurrence", async () => {
    setup();
    const result = await editFileTool.execute(
      { path: "a.txt", oldString: "gamma", newString: "GAMMA" },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("alpha beta GAMMA beta");
  });

  it("replaces every occurrence with replaceAll", async () => {
    setup();
    const result = await editFileTool.execute(
      { path: "a.txt", oldString: "beta", newString: "BETA", replaceAll: true },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("alpha BETA gamma BETA");
  });
});

describe("workdir confinement", () => {
  it("rejects reads outside the workdir", async () => {
    const secret = path.join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    const absolute = await readFileTool.execute({ path: secret }, ctx);
    expect(absolute.isError).toBe(true);
    expect(absolute.content).toContain("escapes the session workdir");

    const traversal = await readFileTool.execute(
      { path: `../${path.basename(outside)}/secret.txt` },
      ctx,
    );
    expect(traversal.isError).toBe(true);
    expect(traversal.content).toContain("escapes the session workdir");
  });

  it("rejects writes and edits outside the workdir", async () => {
    const write = await writeFileTool.execute(
      { path: path.join(outside, "written.txt"), content: "x" },
      ctx,
    );
    expect(write.isError).toBe(true);
    expect(write.content).toContain("escapes the session workdir");

    const edit = await editFileTool.execute(
      { path: path.join(outside, "secret.txt"), oldString: "a", newString: "b" },
      ctx,
    );
    expect(edit.isError).toBe(true);
    expect(edit.content).toContain("escapes the session workdir");
  });

  it("rejects writes through symlinks that point outside", async () => {
    symlinkSync(outside, path.join(dir, "link"));
    const result = await writeFileTool.execute({ path: "link/created.txt", content: "x" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("escapes the session workdir");
  });

  it("rejects grep and glob roots outside the workdir", async () => {
    const grep = await grepTool.execute({ pattern: "secret", path: outside }, ctx);
    expect(grep.isError).toBe(true);
    expect(grep.content).toContain("escapes the session workdir");

    const glob = await globTool.execute({ pattern: "*", path: outside }, ctx);
    expect(glob.isError).toBe(true);
    expect(glob.content).toContain("escapes the session workdir");
  });
});

describe("bash", () => {
  it("runs a command in the workdir and returns its output", async () => {
    const result = await bashTool.execute({ command: "echo hi && pwd" }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("hi");
    expect(result.content).toContain(dir);
  });

  it("flags non-zero exit codes as errors", async () => {
    const result = await bashTool.execute({ command: "exit 3" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("[exit code: 3]");
  });

  it("terminates commands that exceed the timeout", async () => {
    const result = await bashTool.execute({ command: "sleep 1", timeoutMs: 80 }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out");
  }, 10_000);

  it("caps captured output instead of buffering it all", async () => {
    const result = await bashTool.execute({ command: "yes x | head -c 100000" }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("[output truncated at 60000 chars]");
    expect(result.content.length).toBeLessThan(60_200);
  }, 10_000);

  it("does not pass secret-looking environment variables to commands", async () => {
    process.env["JD_TEST_API_KEY"] = "secret-value";
    process.env["JD_TEST_VISIBLE"] = "visible-value";
    try {
      const result = await bashTool.execute(
        {
          command: 'printf "%s|%s" "${JD_TEST_API_KEY:-missing}" "${JD_TEST_VISIBLE:-missing}"',
        },
        ctx,
      );
      expect(result.content).toBe("missing|visible-value");
    } finally {
      delete process.env["JD_TEST_API_KEY"];
      delete process.env["JD_TEST_VISIBLE"];
    }
  });
});

describe("grep and glob", () => {
  beforeEach(() => {
    writeFileSync(path.join(dir, "root.ts"), "const alpha = 1;\n");
    const sub = path.join(dir, "sub");
    mkdirSync(sub);
    writeFileSync(path.join(sub, "file.ts"), "const beta = 2;\n");
    writeFileSync(path.join(sub, "data.json"), '{"const": "inside string"}\n');
  });

  it("grep finds matches with path and line numbers", async () => {
    const result = await grepTool.execute({ pattern: "const" }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("root.ts:1:const alpha = 1;");
    expect(result.content).toContain(`sub${path.sep}file.ts:1:const beta = 2;`);
    // JSON file matches too — this is a plain content search.
    expect(result.content).toContain("data.json");
  });

  it("grep is case-insensitive by default", async () => {
    const result = await grepTool.execute({ pattern: "ALPHA" }, ctx);
    expect(result.content).toContain("root.ts:1");
  });

  it("glob matches nested patterns", async () => {
    const result = await globTool.execute({ pattern: "**/*.ts" }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain(`sub${path.sep}file.ts`);
    expect(result.content).toContain("root.ts");
    expect(result.content).not.toContain("data.json");
  });
});
