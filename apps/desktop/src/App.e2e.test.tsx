// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BtwThread, CoreEvent, Project, Session, SessionMetrics } from "@jd/contracts";

type EventListener = (event: CoreEvent) => void;

const listeners = new Set<EventListener>();
const calls: Array<{ method: string; params: unknown }> = [];

const PROJECT: Project = {
  id: "p-1",
  name: "jd-harness",
  workdir: "/tmp/jd-harness",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

const SESSION: Session = {
  id: "s-1",
  projectId: "p-1",
  title: "Hardening flow",
  workdir: "/tmp/jd-harness",
  backend: "native",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

const BTW_THREAD: BtwThread = {
  id: "btw-1",
  sessionId: "s-1",
  mode: "aside",
  title: "Side check",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

const METRICS: SessionMetrics = {
  sessionId: "s-1",
  turns: 4,
  inputTokens: 1200,
  outputTokens: 350,
  compactions: 1,
  retries: 2,
  permissionPrompts: 3,
  permissionDenials: 1,
  aborts: 1,
  manualInterventions: 4,
  updatedAt: "2026-11-29T00:05:00.000Z",
};

function emitCoreEvent(event: string, params: Record<string, unknown>) {
  for (const listener of listeners) {
    listener({ kind: "event", event, params });
  }
}

vi.mock("./api", () => ({
  coreCall: vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    calls.push({ method, params });
    switch (method) {
      case "project.list":
        return { projects: [PROJECT] };
      case "session.list":
        return { sessions: [SESSION] };
      case "session.open":
        return {
          messages: [],
          usage: { inputTokens: 0, outputTokens: 0, turns: 0 },
        };
      case "config.get":
        return {
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          version: "0.2.0",
          secretKey: "anthropic_api_key",
          requiresApiKey: true,
          permissionMode: "ask",
          agentBackend: "native",
          opencodeModel: "",
        };
      case "models.list":
        return {
          models: [
            {
              id: "claude-sonnet-5-5",
              name: "Claude Sonnet",
              contextLength: 200_000,
              inputPricePerMTok: 3,
              outputPricePerMTok: 15,
            },
          ],
        };
      case "mcp.servers.list":
        return { servers: [] };
      case "mcp.tools.list":
        return { tools: [] };
      case "session.mcp.get":
        return { servers: [] };
      case "skills.list":
        return { skills: [], activeSkillIds: [] };
      case "btw.list":
        return { threads: [] };
      case "btw.create":
        return BTW_THREAD;
      case "btw.send":
      case "message.send":
      case "turn.abort":
      case "permission.respond":
        return { ok: true };
      case "btw.handoff":
        return {
          message: {
            id: "m-handoff",
            sessionId: "s-1",
            role: "user",
            content: [{ type: "text", text: "[BTW Summary — Side check]\n\nKey takeaway." }],
            createdAt: "2026-11-29T00:01:00.000Z",
            usage: null,
          },
        };
      case "usage.get":
        return {
          sessions: [
            {
              sessionId: "s-1",
              title: "Hardening flow",
              turns: 4,
              inputTokens: 1200,
              outputTokens: 350,
              costUsd: 0.0089,
              unpricedTurns: 0,
              byModel: [],
            },
          ],
        };
      case "session.metrics.get":
        return { metrics: METRICS };
      default:
        return {};
    }
  }),
  onCoreEvent: vi.fn(async (listener: EventListener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }),
  shell: {
    secretExists: vi.fn(async () => true),
    setSecret: vi.fn(async () => undefined),
    deleteSecret: vi.fn(async () => undefined),
    restartCore: vi.fn(async () => undefined),
    openExternal: vi.fn(async () => undefined),
  },
}));

import { App } from "./App";

beforeEach(() => {
  calls.length = 0;
  listeners.clear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("Desktop critical E2E flows (Phase 6)", () => {
  it("runs streaming chat, permission approval, turn abort, BTW handoff, and session metrics inspection", async () => {
    render(<App />);

    // Wait for initial session activation
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Hardening flow" })).toBeTruthy(),
    );

    // 1. Send a main message and stream response
    const mainInput = screen.getByPlaceholderText(/Ask jd-harness/i);
    fireEvent.change(mainInput, { target: { value: "Implement feature X" } });
    fireEvent.keyDown(mainInput, { key: "Enter", shiftKey: false });

    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.method === "message.send" &&
            (c.params as { content: string }).content === "Implement feature X",
        ),
      ).toBe(true),
    );

    act(() => {
      emitCoreEvent("turn.started", { sessionId: "s-1" });
      emitCoreEvent("message.delta", {
        sessionId: "s-1",
        messageId: "m-1",
        delta: "Working on X...",
      });
    });
    expect(screen.getByText("Working on X...")).toBeTruthy();

    // 2. Permission modal flow
    act(() => {
      emitCoreEvent("permission.requested", {
        request: {
          requestId: "req-1",
          sessionId: "s-1",
          call: { callId: "c-1", name: "bash", input: { command: "pnpm test" } },
        },
      });
    });
    expect(screen.getByText(/Permission required/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Allow once$/i }));
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.method === "permission.respond" &&
            (c.params as { requestId: string; decision: string }).requestId === "req-1" &&
            (c.params as { decision: string }).decision === "allow",
        ),
      ).toBe(true),
    );
    act(() => {
      emitCoreEvent("permission.resolved", { requestId: "req-1", decision: "allow" });
    });

    // 3. Abort active turn
    fireEvent.click(screen.getByRole("button", { name: /^Abort$/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "turn.abort")).toBe(true));
    act(() => {
      emitCoreEvent("turn.aborted", { sessionId: "s-1" });
    });

    // 4. BTW slash command from main composer -> opens BTW panel and hands off summary
    fireEvent.change(mainInput, { target: { value: "/btw check edge case" } });
    fireEvent.keyDown(mainInput, { key: "Enter", shiftKey: false });
    await waitFor(() => expect(calls.some((c) => c.method === "btw.create")).toBe(true));
    await waitFor(() => expect(calls.some((c) => c.method === "btw.send")).toBe(true));

    act(() => {
      emitCoreEvent("btw.message.completed", {
        sessionId: "s-1",
        threadId: "btw-1",
        message: {
          id: "bm-1",
          threadId: "btw-1",
          role: "assistant",
          content: [{ type: "text", text: "Edge case confirmed." }],
          createdAt: "2026-11-29T00:00:05.000Z",
          usage: null,
        },
      });
    });

    const summarizeBtn = await screen.findByRole("button", { name: "Summarize to main" });
    fireEvent.click(summarizeBtn);
    await waitFor(() =>
      expect(
        calls.some(
          (c) => c.method === "btw.handoff" && (c.params as { mode: string }).mode === "summarize",
        ),
      ).toBe(true),
    );

    // 5. Usage & operational session metrics panel
    fireEvent.click(screen.getByRole("button", { name: "Usage and session metrics" }));
    await waitFor(() => expect(screen.getByLabelText("Active session metrics")).toBeTruthy());
    expect(screen.getByText(/Compactions:/i).parentElement?.textContent).toContain("1");
    expect(screen.getByText(/Retries:/i).parentElement?.textContent).toContain("2");
    expect(screen.getByText(/Manual interventions:/i).parentElement?.textContent).toContain("4");
  });
});
