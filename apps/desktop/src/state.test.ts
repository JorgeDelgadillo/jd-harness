import { describe, expect, it } from "vitest";
import type { Message, Project, Session } from "@jd/contracts";
import { initialState, reducer } from "./state";

const active = { ...initialState, activeId: "s1" };

function message(id: string): Message {
  return {
    id,
    sessionId: "s1",
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    createdAt: "2026-11-20T00:00:00.000Z",
    usage: null,
  };
}

describe("desktop state", () => {
  it("tracks streaming text and reasoning for the same message", () => {
    let state = reducer(active, {
      type: "message.reasoning.delta",
      sessionId: "s1",
      messageId: "m1",
      delta: "thinking",
    });
    expect(state.streaming).toMatchObject({ text: "", reasoning: "thinking" });

    state = reducer(state, {
      type: "message.delta",
      sessionId: "s1",
      messageId: "m1",
      delta: "answer",
    });
    expect(state.streaming).toMatchObject({ text: "answer", reasoning: "thinking" });

    state = reducer(state, {
      type: "message.delta",
      sessionId: "s1",
      messageId: "m2",
      delta: "next",
    });
    expect(state.streaming).toMatchObject({ text: "next", reasoning: "" });
  });

  it("ignores events from other sessions", () => {
    const next = reducer(active, {
      type: "message.delta",
      sessionId: "s2",
      messageId: "m1",
      delta: "nope",
    });
    expect(next).toBe(active);
  });

  it("tracks and clears the live turn status", () => {
    let state = reducer(active, {
      type: "turn.status",
      sessionId: "s1",
      status: { status: "retry", message: "rate limited", attempt: 2 },
    });
    expect(state.turnStatus).toEqual({ status: "retry", message: "rate limited", attempt: 2 });

    state = reducer(state, { type: "turn.started" });
    expect(state.turnActive).toBe(true);
    expect(state.turnStatus).toBeNull();
    expect(state.streaming).toBeNull();

    state = reducer(
      { ...state, streaming: { sessionId: "s1", messageId: "m1", text: "x", reasoning: "y" } },
      { type: "turn.ended" },
    );
    expect(state.turnActive).toBe(false);
    expect(state.streaming).toBeNull();
    expect(state.turnStatus).toBeNull();
  });

  it("clears streaming when its message is persisted", () => {
    const state = reducer(
      { ...active, streaming: { sessionId: "s1", messageId: "m1", text: "answer", reasoning: "" } },
      { type: "message.completed", sessionId: "s1", message: message("m1") },
    );
    expect(state.streaming).toBeNull();
    expect(state.messages.map((item) => item.id)).toEqual(["m1"]);
  });

  it("keeps project selection and session activation scoped", () => {
    const projectA: Project = {
      id: "pa",
      name: "A",
      workdir: "/a",
      createdAt: "t0",
      updatedAt: "t0",
    };
    const projectB = { ...projectA, id: "pb", name: "B", workdir: "/b" };
    const sessionA: Session = {
      id: "sa",
      projectId: "pa",
      title: "A chat",
      workdir: "/a",
      backend: "native",
      createdAt: "t0",
      updatedAt: "t0",
    };
    const sessionB = { ...sessionA, id: "sb", projectId: "pb", workdir: "/b" };

    let state = reducer(initialState, {
      type: "projects.loaded",
      projects: [projectA, projectB],
      activeProjectId: projectA.id,
    });
    state = reducer(state, { type: "sessions.loaded", sessions: [sessionA, sessionB] });
    state = reducer(state, { type: "project.selected", projectId: projectB.id });
    expect(state.activeProjectId).toBe("pb");
    expect(state.activeId).toBeNull();

    state = reducer(state, {
      type: "session.activated",
      sessionId: "sb",
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, turns: 0 },
    });
    expect(state.activeProjectId).toBe("pb");
    expect(state.activeId).toBe("sb");

    state = reducer(state, { type: "project.deleted", projectId: "pb" });
    expect(state.activeProjectId).toBeNull();
    expect(state.activeId).toBeNull();
    expect(state.sessions.map((session) => session.id)).toEqual(["sa"]);
  });

  it("clears turnActive and permission when switching or deleting projects", () => {
    const projectA: Project = {
      id: "pa",
      name: "A",
      workdir: "/a",
      createdAt: "t0",
      updatedAt: "t0",
    };
    const projectB = { ...projectA, id: "pb", name: "B", workdir: "/b" };
    const sessionA: Session = {
      id: "sa",
      projectId: "pa",
      title: "A chat",
      workdir: "/a",
      backend: "native",
      createdAt: "t0",
      updatedAt: "t0",
    };
    const permission = {
      requestId: "req-1",
      sessionId: "sa",
      call: { callId: "c1", name: "shell", input: { command: "ls" } },
    };

    const busy = {
      ...initialState,
      projects: [projectA, projectB],
      activeProjectId: "pa",
      sessions: [sessionA],
      activeId: "sa",
      turnActive: true,
      permission,
    };

    const switched = reducer(busy, { type: "project.selected", projectId: "pb" });
    expect(switched.turnActive).toBe(false);
    expect(switched.permission).toBeNull();

    const deleted = reducer(busy, { type: "project.deleted", projectId: "pa" });
    expect(deleted.turnActive).toBe(false);
    expect(deleted.permission).toBeNull();
    expect(deleted.activeId).toBeNull();
  });

  it("upserts tool calls by callId", () => {
    const initial = reducer(active, {
      type: "toolcall.updated",
      call: {
        callId: "c1",
        sessionId: "s1",
        name: "shell",
        input: { command: "ls" },
        state: "running",
        result: null,
        isError: false,
        durationMs: null,
      },
    });
    const updated = reducer(initial, {
      type: "toolcall.updated",
      call: {
        callId: "c1",
        sessionId: "s1",
        name: "shell",
        input: { command: "ls" },
        state: "done",
        result: "ok",
        isError: false,
        durationMs: 12,
        detail: "$ ls",
      },
    });
    expect(updated.calls).toHaveLength(1);
    expect(updated.calls[0]).toMatchObject({ state: "done", detail: "$ ls" });
  });
});
