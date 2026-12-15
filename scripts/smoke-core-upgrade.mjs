// Compare real Node and Rust stdio responses while the source WAL is live.
import { Storage } from "../packages/storage/dist/index.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = mkdtempSync(join(tmpdir(), "jd-upgrade-"));
const rust = "rust/workspace/target/debug/jd-core";
const children = new Set();
async function start(command, args, env) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
  children.add(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  const startup = setTimeout(() => child.kill(), 10000);
  const ready = await lines.next();
  clearTimeout(startup);
  assert.equal(JSON.parse(ready.value).event, "core.ready");
  return async function call(method, params = {}) {
    const id = String(++seq);
    child.stdin.write(JSON.stringify({ kind: "request", id, method, params }) + "\n");
    const timer = setTimeout(() => child.kill(), 10000);
    try {
      while (true) {
        const line = await lines.next();
        assert(!line.done, method);
        const msg = JSON.parse(line.value);
        if (msg.kind !== "response" || msg.id !== id) continue;
        assert.equal(msg.error, undefined, JSON.stringify(msg.error));
        return msg.result;
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

try {
  for (const override of [true, false]) {
    const root = join(home, String(override));
    const legacy = override
      ? root
      : join(
          root,
          process.platform === "darwin" ? "Library/Application Support" : ".local/share",
          "jd-harness",
        );
    mkdirSync(legacy, { recursive: true });
    const env = { ...process.env, HOME: root, JD_WORKDIR: root };
    delete env.JD_HOME;
    if (override) env.JD_HOME = root;
    writeFileSync(
      join(legacy, "config.json"),
      JSON.stringify(
        override ? { provider: "openai", model: "audit-model" } : { provider: "ollama" },
      ),
    );
    const node = await start(process.execPath, ["packages/core/dist/main.js"], env);
    const { id: sessionId } = await node("session.create", { title: "before" });
    await node("session.taskState.set", { sessionId, taskState: { goals: ["keep me"] } });
    const { id: threadId } = await node("btw.create", { sessionId, mode: "ask" });
    const storage = new Storage(join(legacy, "db.sqlite"));
    const createdAt = new Date().toISOString();
    const usage = { inputTokens: 17, outputTokens: 3 };
    try {
      storage.appendMessage({
        id: "before",
        sessionId,
        role: "user",
        content: [{ type: "text", text: "Previous request" }],
        createdAt,
        usage: null,
      });
      storage.appendMessage({
        id: "answer",
        sessionId,
        role: "assistant",
        content: [{ type: "text", text: "Previous response" }],
        createdAt,
        usage,
      });
      storage.appendUsage(
        { sessionId, provider: "openai", model: "audit-model", usage },
        createdAt,
      );
      storage.saveArtifact({
        id: "test",
        sessionId,
        toolName: "read_file",
        content: "First line\nSecond",
        preview: "First",
        createdAt,
      });
      storage.setSessionMcpServer(sessionId, "demo", true, ["echo"]);
    } finally {
      storage.close();
    }
    const native = await start(rust, [], env);
    for (const [method, params] of Object.entries({
      "config.get": {},
      "project.list": {},
      "session.mcp.get": { sessionId },
      "session.artifacts.list": { sessionId },
      "session.artifact.read": { sessionId, artifactId: "test" },
      "usage.get": {},
      "btw.open": { threadId },
      "mcp.servers.list": {},
      "mcp.tools.list": {},
      "session.list": {},
      "session.open": { sessionId },
      "session.taskState.get": { sessionId },
      "session.metrics.get": { sessionId },
      "btw.list": { sessionId },
      "session.search": { query: "request" },
      "skills.list": { sessionId },
    })) {
      assert.deepEqual(await native(method, params), await node(method, params), method);
    }
    await native("config.setModel", { model: "updated" });
    await native("session.create", { title: "after" });
    await node("session.create", { title: "node only" });
    const reopened = await start(rust, [], env);
    assert.equal((await reopened("config.get")).model, "updated");
    assert.deepEqual((await reopened("session.list")).sessions.map((s) => s.title).sort(), [
      "after",
      "before",
    ]);
    assert.deepEqual((await node("session.list")).sessions.map((s) => s.title).sort(), [
      "before",
      "node only",
    ]);
  }
  console.log("Core upgrade smoke passed");
} finally {
  await Promise.all(
    [...children].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }),
  );
  rmSync(home, { recursive: true, force: true });
}
