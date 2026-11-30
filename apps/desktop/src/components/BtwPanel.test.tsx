// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BtwMessage, BtwThread } from "@jd/contracts";
import { BtwPanel } from "./BtwPanel";

afterEach(cleanup);

const THREAD: BtwThread = {
  id: "btw-1",
  sessionId: "s-1",
  mode: "ask",
  title: "Check auth flow",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

const MESSAGES: BtwMessage[] = [
  {
    id: "bm-1",
    threadId: "btw-1",
    role: "user",
    content: [{ type: "text", text: "Where is auth validated?" }],
    createdAt: "2026-11-29T00:00:00.000Z",
    usage: null,
  },
  {
    id: "bm-2",
    threadId: "btw-1",
    role: "assistant",
    content: [{ type: "text", text: "In packages/core/src/permissions.ts." }],
    createdAt: "2026-11-29T00:00:01.000Z",
    usage: null,
  },
];

describe("BtwPanel", () => {
  it("supports creating Aside, Tangent, and Ask threads", () => {
    const onCreate = vi.fn();
    render(
      <BtwPanel
        threads={[]}
        activeThreadId={null}
        messages={[]}
        calls={[]}
        streaming={null}
        turnActive={false}
        onCreate={onCreate}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onClear={vi.fn()}
        onDismiss={vi.fn()}
        onHandoff={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "+ Aside" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Tangent" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Ask" }));

    expect(onCreate).toHaveBeenNthCalledWith(1, "aside");
    expect(onCreate).toHaveBeenNthCalledWith(2, "tangent");
    expect(onCreate).toHaveBeenNthCalledWith(3, "ask");
  });

  it("renders messages and triggers explicit summarize, inject, clear, and dismiss actions", async () => {
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    const onClear = vi.fn();
    const onDismiss = vi.fn();
    render(
      <BtwPanel
        threads={[THREAD]}
        activeThreadId={THREAD.id}
        messages={MESSAGES}
        calls={[]}
        streaming={null}
        turnActive={false}
        onCreate={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        onClear={onClear}
        onDismiss={onDismiss}
        onHandoff={onHandoff}
      />,
    );

    expect(screen.getByText("Ask (read-only)")).toBeTruthy();
    expect(screen.getByText("Where is auth validated?")).toBeTruthy();
    expect(screen.getByText("In packages/core/src/permissions.ts.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Summarize to main" }));
    await waitFor(() => expect(onHandoff).toHaveBeenCalledWith("summarize"));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Inject full" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    fireEvent.click(screen.getByRole("button", { name: "Inject full" }));
    await waitFor(() => expect(onHandoff).toHaveBeenCalledWith("inject"));

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
