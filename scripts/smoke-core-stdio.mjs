import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";

const coreEntry = process.argv[2] ?? "packages/core/dist/main.js";
const nodeBin = process.argv[3] ?? process.execPath;
const home = mkdtempSync(path.join(tmpdir(), "jd-smoke-home-"));
const workdir = mkdtempSync(path.join(tmpdir(), "jd-smoke-work-"));
const core = spawn(nodeBin, coreEntry === "--rust" ? [] : [coreEntry], {
  env: { ...process.env, JD_HOME: home, JD_WORKDIR: workdir },
  stdio: ["pipe", "pipe", "inherit"],
});

const events = [];
const pending = new Map();
let nextId = 1;

readline.createInterface({ input: core.stdout }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    throw new Error(`non-JSON line from core: ${line}`);
  }
  if (message.kind === "event") events.push(message);
  else if (message.kind === "response") {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  } else if (message.kind === "request") {
    // The shell owns secrets; no key is needed for this smoke.
    core.stdin.write(`${JSON.stringify({ kind: "response", id: message.id, result: null })}\n`);
  }
});

function call(method, params = {}) {
  const id = `s${nextId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    core.stdin.write(`${JSON.stringify({ kind: "request", id, method, params })}\n`);
  });
}

function waitFor(predicate, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${label}`));
      }
    }, 20);
  });
}

try {
  await waitFor((event) => event.event === "core.ready", "core.ready");
  const session = await call("session.create", { title: "smoke" });
  if (!session?.id) throw new Error("session.create returned no id");

  const opened = await call("session.open", { sessionId: session.id });
  if (!Array.isArray(opened?.messages) || opened.messages.length !== 0) {
    throw new Error("new session should open with an empty transcript");
  }

  const listed = await call("session.list");
  if (!listed?.sessions?.some((item) => item.id === session.id)) {
    throw new Error("created session missing from session.list");
  }

  // Exercise Phase 4-6 wire commands over real stdio transport
  const taskState = await call("session.taskState.set", {
    sessionId: session.id,
    taskState: { goals: ["smoke goal"] },
  });
  if (taskState?.taskState?.goals?.[0] !== "smoke goal") {
    throw new Error("session.taskState.set failed to persist goals");
  }

  const btw = await call("btw.create", { sessionId: session.id, mode: "ask" });
  if (!btw?.id) throw new Error("btw.create returned no id");
  const btwList = await call("btw.list", { sessionId: session.id });
  if (!btwList?.threads?.some((t) => t.id === btw.id)) {
    throw new Error("created BTW thread missing from btw.list");
  }
  await call("btw.delete", { threadId: btw.id });

  const metrics = await call("session.metrics.get", { sessionId: session.id });
  if (metrics?.metrics?.sessionId !== session.id || metrics?.metrics?.manualInterventions !== 0) {
    throw new Error("session.metrics.get returned unexpected shape");
  }

  await call("session.delete", { sessionId: session.id });
  console.log("SMOKE CORE STDIO: PASS");
} catch (error) {
  console.error("SMOKE CORE STDIO: FAIL", error);
  process.exitCode = 1;
} finally {
  core.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
}
