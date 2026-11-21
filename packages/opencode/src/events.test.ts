import { describe, expect, it } from "vitest";
import { mapOpenCodeEvent } from "./events";
import { parseModelId, toModelInfo } from "./types";

const base = { sessionID: "ses_1", assistantMessageID: "msg_1" };

describe("mapOpenCodeEvent", () => {
  it("maps text deltas", () => {
    expect(
      mapOpenCodeEvent({
        type: "session.text.delta",
        data: { ...base, delta: "pong" },
      }),
    ).toEqual({
      type: "text",
      sessionId: "ses_1",
      messageId: "msg_1",
      delta: "pong",
    });
  });

  it("maps tool start, call, success and failure", () => {
    expect(
      mapOpenCodeEvent({
        type: "session.tool.input.started",
        data: { ...base, id: "call_1", name: "bash" },
      }),
    ).toEqual({
      type: "tool-start",
      sessionId: "ses_1",
      messageId: "msg_1",
      callId: "call_1",
      name: "bash",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.tool.called",
        data: { ...base, id: "call_1", input: { command: "ls" } },
      }),
    ).toMatchObject({
      type: "tool-call",
      callId: "call_1",
      input: { command: "ls" },
    });

    expect(
      mapOpenCodeEvent({
        type: "session.tool.success",
        data: { ...base, id: "call_1", content: [{ type: "text", text: "ok" }] },
      }),
    ).toMatchObject({ type: "tool-result", content: "ok", isError: false });

    expect(
      mapOpenCodeEvent({
        type: "session.tool.failed",
        data: { ...base, id: "call_1", error: { description: "boom" } },
      }),
    ).toMatchObject({ type: "tool-result", content: "boom", isError: true });
  });

  it("maps permission requests and usage", () => {
    expect(
      mapOpenCodeEvent({
        type: "permission.asked",
        data: {
          ...base,
          id: "perm_1",
          action: "bash",
          resources: ["npm test"],
          message: "Run tests?",
        },
      }),
    ).toEqual({
      type: "permission",
      sessionId: "ses_1",
      requestId: "perm_1",
      action: "bash",
      resources: ["npm test"],
      message: "Run tests?",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.usage.updated",
        data: { ...base, cost: 0.01, tokens: { input: 10, output: 4 } },
      }),
    ).toEqual({
      type: "usage",
      sessionId: "ses_1",
      cost: 0.01,
      inputTokens: 10,
      outputTokens: 4,
    });
  });

  it("maps completion outcomes and ignores unrelated events", () => {
    expect(
      mapOpenCodeEvent({
        type: "session.execution.succeeded",
        data: { sessionID: "ses_1" },
      }),
    ).toEqual({
      type: "done",
      sessionId: "ses_1",
      outcome: "succeeded",
      error: null,
    });
    expect(
      mapOpenCodeEvent({
        type: "session.execution.failed",
        data: { sessionID: "ses_1", error: { message: "quota exceeded" } },
      }),
    ).toEqual({
      type: "done",
      sessionId: "ses_1",
      outcome: "failed",
      error: "quota exceeded",
    });
    expect(
      mapOpenCodeEvent({
        type: "session.execution.failed",
        data: { sessionID: "ses_1", error: { data: { message: "no access" } } },
      }),
    ).toMatchObject({ type: "done", error: "no access" });
    expect(
      mapOpenCodeEvent({
        type: "session.execution.failed",
        data: { sessionID: "ses_1", error: "boom" },
      }),
    ).toMatchObject({ type: "done", error: "boom" });
    expect(
      mapOpenCodeEvent({
        type: "session.tool.input.delta",
        data: { ...base, id: "call_1", delta: "{\"comm" },
      }),
    ).toEqual({
      type: "tool-input",
      sessionId: "ses_1",
      messageId: "msg_1",
      callId: "call_1",
      delta: "{\"comm",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.tool.input.ended",
        data: { ...base, id: "call_1", text: "{\"command\":\"ls\"}" },
      }),
    ).toEqual({
      type: "tool-input-end",
      sessionId: "ses_1",
      messageId: "msg_1",
      callId: "call_1",
      text: "{\"command\":\"ls\"}",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.reasoning.started",
        data: { ...base, ordinal: 0 },
      }),
    ).toEqual({
      type: "reasoning-start",
      sessionId: "ses_1",
      messageId: "msg_1",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.reasoning.delta",
        data: { ...base, delta: "Let me think." },
      }),
    ).toEqual({
      type: "reasoning",
      sessionId: "ses_1",
      messageId: "msg_1",
      delta: "Let me think.",
    });

    expect(
      mapOpenCodeEvent({
        type: "session.step.started",
        data: { ...base, started: 0 },
      }),
    ).toEqual({
      type: "status",
      sessionId: "ses_1",
      status: "thinking",
      message: null,
      attempt: null,
    });
  });

  it("maps retry and busy status", () => {
    expect(
      mapOpenCodeEvent({
        type: "session.status",
        data: {
          sessionID: "ses_1",
          status: {
            type: "retry",
            attempt: 2,
            message: "rate limited",
            next: 0,
            action: { message: "Provider is busy" },
          },
        },
      }),
    ).toEqual({
      type: "status",
      sessionId: "ses_1",
      status: "retry",
      message: "Provider is busy",
      attempt: 2,
    });

    expect(
      mapOpenCodeEvent({
        type: "session.status",
        data: { sessionID: "ses_1", status: { type: "busy" } },
      }),
    ).toEqual({
      type: "status",
      sessionId: "ses_1",
      status: "busy",
      message: null,
      attempt: null,
    });

    expect(
      mapOpenCodeEvent({
        type: "session.retry.scheduled",
        data: { ...base, attempt: 1, at: 0, error: { message: "quota" } },
      }),
    ).toEqual({
      type: "status",
      sessionId: "ses_1",
      status: "retry",
      message: "quota",
      attempt: 1,
    });

    expect(
      mapOpenCodeEvent({
        type: "session.status",
        data: { sessionID: "ses_1", status: { type: "idle" } },
      }),
    ).toBeNull();
  });
});

describe("OpenCode model mapping", () => {
  it("maps provider/model IDs, context and prices", () => {
    expect(
      toModelInfo({
        id: "hy4",
        providerID: "opencode-go",
        modelID: "hy4-flash-free",
        name: "Hy4 Flash Free",
        limit: { context: 1_000_000 },
        cost: [{ input: 0.5, output: 1.5 }],
      }),
    ).toEqual({
      id: "opencode-go/hy4-flash-free",
      name: "Hy4 Flash Free",
      contextLength: 1_000_000,
      inputPricePerMTok: 0.5,
      outputPricePerMTok: 1.5,
    });
  });

  it("splits provider IDs at the first slash only", () => {
    expect(parseModelId("opencode-go/qwen4-max")).toEqual({
      providerID: "opencode-go",
      modelID: "qwen4-max",
    });
    expect(parseModelId("opencode/vendor/model")).toEqual({
      providerID: "opencode",
      modelID: "vendor/model",
    });
    expect(parseModelId("broken")).toBeNull();
  });
});
