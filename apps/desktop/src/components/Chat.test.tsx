/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@jd/contracts";
import { Chat } from "./Chat";

afterEach(cleanup);

const message: Message = {
  id: "m1",
  sessionId: "s1",
  role: "assistant",
  content: [{ type: "text", text: "See `src/App.tsx` for the entry point." }],
  createdAt: "2026-11-20T00:00:00.000Z",
  usage: null,
};

function renderChat(onOpenFile: (path: string) => void, streaming: boolean) {
  return render(
    <Chat
      messages={streaming ? [] : [message]}
      calls={[]}
      streaming={
        streaming
          ? {
              sessionId: "s1",
              messageId: "m1",
              text: "Editing `packages/core/src/engine.ts` now.",
              reasoning: "",
            }
          : null
      }
      turnActive={streaming}
      turnStatus={null}
      canBranch={false}
      onBranch={() => undefined}
      onOpenFile={onOpenFile}
    />,
  );
}

describe("Chat file references", () => {
  it("opens a file when inline code is clicked in a completed message", () => {
    const onOpenFile = vi.fn();
    renderChat(onOpenFile, false);
    fireEvent.click(screen.getByText("src/App.tsx"));
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx");
  });

  it("opens a file when inline code is clicked while streaming", () => {
    const onOpenFile = vi.fn();
    renderChat(onOpenFile, true);
    fireEvent.click(screen.getByText("packages/core/src/engine.ts"));
    expect(onOpenFile).toHaveBeenCalledWith("packages/core/src/engine.ts");
  });

  it("does not make commands clickable", () => {
    const onOpenFile = vi.fn();
    render(
      <Chat
        messages={[
          {
            ...message,
            content: [{ type: "text", text: "Run `pnpm test` before committing." }],
          },
        ]}
        calls={[]}
        streaming={null}
        turnActive={false}
        turnStatus={null}
        canBranch={false}
        onBranch={() => undefined}
        onOpenFile={onOpenFile}
      />,
    );
    fireEvent.click(screen.getByText("pnpm test"));
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});
