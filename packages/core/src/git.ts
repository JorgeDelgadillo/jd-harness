import { execFile } from "node:child_process";
import type { GitFileChange, GitStatus } from "@jd/contracts";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run git without a shell; resolves even for non-zero git exit codes. */
export function runGit(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise<GitResult>((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("git is not installed"));
          return;
        }
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code });
      },
    );
  });
}

/** Parse `git status --porcelain=v1 -b --untracked-files=all`. */
export function parseGitStatus(output: string): GitStatus {
  let branch: string | null = null;
  const files: GitFileChange[] = [];

  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      branch = header.split("...")[0] ?? header;
      if (branch.startsWith("No commits yet on ")) {
        branch = branch.slice("No commits yet on ".length);
      }
      continue;
    }
    if (line.length < 3) continue;

    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";
    let path = line.slice(3);
    const rename = path.indexOf(" -> ");
    if (rename !== -1) path = path.slice(rename + 4);

    const untracked = indexStatus === "?" && worktreeStatus === "?";
    files.push({
      path,
      indexStatus,
      worktreeStatus,
      untracked,
      staged: !untracked && indexStatus !== " ",
      unstaged: untracked || worktreeStatus !== " ",
    });
  }

  return { available: true, isRepo: true, branch, files, error: null };
}
