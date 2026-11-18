import { spawn } from "node:child_process";
import type { Tool, ToolResult } from "../types";
import { asString, errorMessage, positiveInt, truncate } from "../util";

const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 120_000;

export const bashTool: Tool = {
  name: "bash",
  description:
    "Run a shell command with bash in the session workdir. stdout and stderr are combined and truncated. Use it for builds, tests, git, and quick inspection.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The bash command to run." },
      timeoutMs: { type: "number", description: `Kill the command after this many ms (default ${DEFAULT_TIMEOUT_MS}).` },
    },
    required: ["command"],
  },
  async execute(input, ctx) {
    const command = asString(input["command"]);
    if (command.length === 0) {
      return { content: "bash failed: command must not be empty", isError: true };
    }
    const timeoutMs = positiveInt(input["timeoutMs"], DEFAULT_TIMEOUT_MS);

    return new Promise<ToolResult>((resolve) => {
      let child;
      try {
        child = spawn("bash", ["-c", command], { cwd: ctx.workdir });
      } catch (err) {
        resolve({ content: `bash failed to start: ${errorMessage(err)}`, isError: true });
        return;
      }

      let out = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ content: `bash failed: ${errorMessage(err)}`, isError: true });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          resolve({
            content: `Command timed out after ${timeoutMs}ms and was terminated.\n${truncate(out, MAX_OUTPUT_CHARS)}`,
            isError: true,
          });
          return;
        }
        const suffix = code === 0 ? "" : `\n[exit code: ${code ?? "signal"}]`;
        resolve({ content: truncate(out + suffix, MAX_OUTPUT_CHARS), isError: code !== 0 });
      });
      ctx.signal.addEventListener("abort", () => {
        child.kill("SIGTERM");
      }, { once: true });
    });
  },
};
