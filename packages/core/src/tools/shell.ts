import { spawn } from "node:child_process";
import type { Tool, ToolResult } from "../types";
import { asString, errorMessage, positiveInt } from "../util";

const MAX_OUTPUT_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 120_000;

/** Environment names that look like credentials are not passed to bash. */
const SECRET_ENV_NAME =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|AUTH_?TOKEN|SESSION_?KEY|CLIENT_?SECRET|PAT)(?:_|$)|PASSWORD|PASSWD/i;
/** Shell/library startup hooks that could silently execute code. */
const UNSAFE_ENV_NAMES = new Set([
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "GLOBIGNORE",
  "PROMPT_COMMAND",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
]);

function bashEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (UNSAFE_ENV_NAMES.has(key) || SECRET_ENV_NAME.test(key)) continue;
    env[key] = value;
  }
  return env;
}

export const bashTool: Tool = {
  name: "bash",
  description:
    "Run a shell command with bash in the session workdir. stdout and stderr are combined and truncated. Use it for builds, tests, git, and quick inspection.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The bash command to run." },
      timeoutMs: {
        type: "number",
        description: `Kill the command after this many ms (default ${DEFAULT_TIMEOUT_MS}).`,
      },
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
        child = spawn("bash", ["-c", command], {
          cwd: ctx.workdir,
          env: bashEnv(),
          // A process group lets timeout/abort stop grandchildren too.
          detached: process.platform !== "win32",
        });
      } catch (err) {
        resolve({ content: `bash failed to start: ${errorMessage(err)}`, isError: true });
        return;
      }

      let out = "";
      let truncated = false;
      let timedOut = false;
      const append = (chunk: Buffer) => {
        if (truncated) return;
        const text = chunk.toString("utf8");
        const remaining = MAX_OUTPUT_CHARS - out.length;
        if (text.length <= remaining) {
          out += text;
          return;
        }
        out += text.slice(0, remaining);
        truncated = true;
      };
      const stop = () => {
        if (process.platform === "win32" || child.pid === undefined) {
          child.kill("SIGTERM");
          return;
        }
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);

      child.stdout.on("data", append);
      child.stderr.on("data", append);
      const onAbort = () => stop();
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ content: `bash failed: ${errorMessage(err)}`, isError: true });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        const marker = truncated ? `\n…[output truncated at ${MAX_OUTPUT_CHARS} chars]` : "";
        if (timedOut) {
          resolve({
            content: `Command timed out after ${timeoutMs}ms and was terminated.\n${out}${marker}`,
            isError: true,
          });
          return;
        }
        const suffix = code === 0 ? "" : `\n[exit code: ${code ?? "signal"}]`;
        resolve({ content: `${out}${marker}${suffix}`, isError: code !== 0 });
      });
    });
  },
};
