#!/usr/bin/env node
// Exercise the Rust stdio bridge with isolated CLI substitutes. No credentials needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const backend = basename(process.argv[1], ".mjs");
const lines = (input) => createInterface({ input, crlfDelay: Infinity });
const send = (value) => console.log(JSON.stringify(value));
const command = "echo test";

async function antigravityFixture() {
  if (process.argv.includes("--status")) return;
  if (process.argv.includes("models"))
    return console.log("Fetching available models...\ntest\tFixture");
  assert(process.argv.includes("acp"));
  const sessionId = "thread-1";
  const update = (value) =>
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
  const toolCall = { toolCallId: "tool", title: "shell", rawInput: { command } };
  let resumed = false;
  let model;
  let prompt;
  let promptId;
  for await (const line of lines(process.stdin)) {
    const msg = JSON.parse(line);
    assert.equal(msg.jsonrpc, "2.0");
    const reply = (result, id = msg.id) => send({ jsonrpc: "2.0", id, result });
    switch (msg.method) {
      case "initialize":
        assert.equal(msg.params.protocolVersion, 1);
        reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        break;
      case "session/new":
      case "session/load":
        assert.equal(msg.params.cwd, process.env.JD_WORKDIR);
        resumed = msg.method === "session/load";
        if (resumed) {
          assert.equal(msg.params.sessionId, sessionId);
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Previous turn" },
          });
        }
        reply({
          ...(resumed ? {} : { sessionId }),
          configOptions: [
            { id: "choice", category: "model", type: "select", currentValue: "standard" },
          ],
        });
        break;
      case "session/set_config_option":
        assert.equal(msg.params.configId, "choice");
        model = msg.params.value;
        reply({});
        break;
      case "session/prompt":
        assert.equal(model, "test");
        assert.equal(msg.params.sessionId, sessionId);
        prompt = msg.params.prompt[0].text;
        promptId = msg.id;
        assert.equal(resumed, prompt !== "allow");
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
        update({ sessionUpdate: "tool_call", ...toolCall });
        send({
          jsonrpc: "2.0",
          method: "session/request_permission",
          id: "perm",
          params: {
            sessionId,
            toolCall,
            options: [
              { kind: "allow_always", optionId: "always" },
              { kind: "allow_once", optionId: "yes" },
              { kind: "reject_once", optionId: "no" },
            ],
          },
        });
        break;
      case "session/cancel":
        return;
      default:
        assert.equal(msg.id, "perm");
        if (prompt === "abort") return;
        assert.deepEqual(msg.result.outcome, {
          outcome: "selected",
          optionId: prompt === "allow" ? "yes" : "no",
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tool",
          status: prompt === "allow" ? "completed" : "failed",
        });
        reply({ stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } }, promptId);
    }
  }
}

async function fixture() {
  if (process.argv.includes("--version")) return console.log(backend + " 1.0");
  if (backend === "antigravity") return antigravityFixture();
  if (process.argv.includes("status")) return send({ loggedIn: true });
  let resumed = false;
  let prompt;
  const threadId = "thread-1";
  const turnId = "turn-1";
  const item = { type: "commandExecution", id: "tool", command };
  function event(method, params, id) {
    send({ method, id, params: { threadId, turnId, ...params } });
  }
  function usage(turns) {
    event("thread/tokenUsage/updated", {
      tokenUsage: {
        last: { inputTokens: 5, outputTokens: 2 },
        total: { inputTokens: 5 * turns, outputTokens: 2 * turns, totalTokens: 7 * turns },
      },
    });
  }
  for await (const line of lines(process.stdin)) {
    const msg = JSON.parse(line);
    const reply = (result) => send({ id: msg.id, result });
    if (backend === "codex") {
      switch (msg.method) {
        case "initialize":
          reply({});
          break;
        case "initialized":
          break;
        case "model/list":
          reply({ data: [{ model: "test", displayName: "Fixture" }] });
          break;
        case "thread/resume":
        case "thread/start":
          assert.equal(msg.params.model, "test");
          resumed = msg.method === "thread/resume";
          if (resumed) assert.equal(msg.params.threadId, threadId);
          reply({ thread: { id: threadId }, model: "test" });
          break;
        case "turn/start":
          prompt = msg.params.input[0].text;
          assert.equal(resumed, prompt !== "allow");
          reply({ turn: { id: turnId } });
          if (resumed) usage(1);
          event("item/agentMessage/delta", { itemId: "text", delta: "Hello" });
          event("item/completed", { item: { type: "agentMessage", id: "text", text: "Hello" } });
          event("item/started", { item });
          event("item/commandExecution/requestApproval", { itemId: "tool", command }, 7);
          break;
        default:
          assert.equal(msg.id, 7);
          assert.equal(msg.result.decision, prompt === "allow" ? "accept" : "decline");
          event("item/completed", {
            item: { ...item, status: prompt === "allow" ? "completed" : "declined" },
          });
          usage(resumed ? 2 : 1);
          event("turn/completed", { turn: { id: turnId, status: "completed" } });
      }
    } else if (msg.type === "control_request") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { models: [{ value: "test", displayName: "Fixture" }] },
        },
      });
    } else if (msg.type === "user") {
      prompt = msg.message.content;
      assert.equal(process.argv[process.argv.indexOf("--model") + 1], "test");
      assert.equal(process.argv.includes("--resume"), prompt !== "allow");
      if (prompt !== "allow")
        assert.equal(process.argv[process.argv.indexOf("--resume") + 1], threadId);
      send({ type: "system", subtype: "init", session_id: threadId, model: "test" });
      send({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { text: "Hello" } },
      });
      send({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Hello" },
            { type: "tool_use", id: "tool", name: "Bash", input: { command } },
          ],
        },
      });
      send({
        type: "control_request",
        request_id: "perm",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          tool_use_id: "tool",
          input: { command },
        },
      });
    } else {
      assert.equal(msg.response.request_id, "perm");
      assert.equal(msg.response.response.behavior, prompt === "allow" ? "allow" : "deny");
      send({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool",
              content: "ok",
              is_error: prompt !== "allow",
            },
          ],
        },
      });
      send({
        type: "result",
        subtype: "success",
        result: "Hello",
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    }
  }
}

async function smoke() {
  const home = mkdtempSync(join(tmpdir(), "jd-cli-"));
  function install(name) {
    const path = join(home, name + ".mjs");
    copyFileSync(new URL(import.meta.url), path);
    chmodSync(path, 0o755);
    return path;
  }
  const core = spawn("rust/workspace/target/debug/jd-core", [], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      JD_HOME: home,
      JD_WORKDIR: home,
      JD_CODEX_BIN: install("codex"),
      JD_CLAUDE_BIN: install("claude"),
      JD_AGY_BIN: install("antigravity"),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const output = lines(core.stdout)[Symbol.asyncIterator]();
  const queue = [];
  let count = 0;
  async function wait(predicate, label) {
    const timer = setTimeout(() => core.kill(), 12000);
    try {
      for (;;) {
        const index = queue.findIndex(predicate);
        if (index >= 0) return queue.splice(index, 1)[0];
        const { done, value } = await output.next();
        assert(!done, "Core exited waiting for " + label + " " + JSON.stringify(queue));
        const msg = JSON.parse(value);
        if (msg.kind === "request")
          core.stdin.write(JSON.stringify({ kind: "response", id: msg.id, result: null }) + "\n");
        else queue.push(msg);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const event = async (name) => (await wait((m) => m.event === name, name)).params;
  async function call(method, params) {
    const id = String(++count);
    core.stdin.write(JSON.stringify({ kind: "request", id, method, params }) + "\n");
    const response = await wait((m) => m.id === id, method);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  try {
    await event("core.ready");
    for (const backend of ["codex", "claude", "antigravity"]) {
      const status = await call("cli.status", { backend });
      assert.equal(status.authenticated, true);
      assert.equal(status.models[0].id, "test");
      await call("config.setBackend", { backend });
      const session = await call("session.create", { workdir: home });
      assert.equal(session.backend, backend);
      const sessionId = session.id;
      await assert.rejects(call("session.setCliModel", { sessionId, model: "--help" }));
      await call("session.setCliModel", { sessionId, model: "test" });
      for (const content of ["allow", "deny", "abort"]) {
        queue.length = 0;
        await call("message.send", { sessionId, content });
        assert.equal((await event("message.delta")).delta, "Hello");
        const { request } = await event("permission.requested");
        assert.equal(request.call.input.command, command);
        if (content === "abort") await call("turn.abort", { sessionId });
        else
          await call("permission.respond", {
            requestId: request.requestId,
            decision: content,
            remember: false,
          });
        assert.equal(
          (await event("permission.resolved")).decision,
          content === "allow" ? "allow" : "deny",
        );
        if (content === "abort") {
          await event("turn.aborted");
          break;
        }
        await event("turn.completed");
        await event("usage.updated");
        assert.equal((await event("toolcall.updated")).call.state, "running");
        assert.equal(
          (await event("toolcall.updated")).call.state,
          content === "allow" ? "done" : "failed",
        );
        const { messages } = await call("session.open", { sessionId });
        assert.equal(messages.at(-1).content[0].text, "Hello");
        assert.equal(messages.at(-1).usage.inputTokens, 5);
        await assert.rejects(call("session.setBackend", { sessionId, backend: "native" }));
      }
      console.log(backend + " CLI smoke passed");
    }
  } finally {
    if (core.exitCode === null && !core.killed) {
      core.stdin.end();
      await once(core, "exit");
    }
    rmSync(home, { recursive: true, force: true });
  }
}

if (["codex", "claude", "antigravity"].includes(backend)) await fixture();
else await smoke();
