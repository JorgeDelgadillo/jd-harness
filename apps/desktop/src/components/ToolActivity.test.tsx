/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCallInfo } from "@jd/contracts";
import { ToolActivity } from "./ToolActivity";

afterEach(cleanup);

function call(overrides: Partial<ToolCallInfo>): ToolCallInfo {
  return {
    callId: "c1",
    sessionId: "s1",
    name: "shell",
    input: {},
    state: "running",
    result: null,
    isError: false,
    durationMs: null,
    ...overrides,
  };
}

describe("ToolActivity", () => {
  it("shows a Thinking state before the first token", () => {
    render(<ToolActivity calls={[]} reasoning="" status={null} hasText={false} />);
    expect(screen.getByText("Thinking")).toBeTruthy();
  });

  it("renders reasoning and lets the user hide it", () => {
    render(
      <ToolActivity calls={[]} reasoning="Let me inspect the repo" status={null} hasText={false} />,
    );
    expect(screen.getByText("Let me inspect the repo")).toBeTruthy();
    fireEvent.click(screen.getByText("hide thinking"));
    expect(screen.queryByText("Let me inspect the repo")).toBeNull();
  });

  it("keeps completed calls visible next to running ones", () => {
    render(
      <ToolActivity
        calls={[
          call({ callId: "c1", detail: "$ ls", state: "running" }),
          call({ callId: "c2", name: "read", detail: "src/a.ts", state: "done", durationMs: 12 }),
        ]}
        reasoning=""
        status={null}
        hasText
      />,
    );
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.getByText("$ ls")).toBeTruthy();
    expect(screen.getByText("src/a.ts")).toBeTruthy();
    expect(screen.getByText("1/2 tools")).toBeTruthy();
  });

  it("renders retry status and its message", () => {
    render(
      <ToolActivity
        calls={[]}
        reasoning=""
        status={{ status: "retry", message: "rate limited", attempt: 2 }}
        hasText={false}
      />,
    );
    expect(screen.getByText("Retrying (attempt 2)")).toBeTruthy();
    expect(screen.getByText("rate limited")).toBeTruthy();
  });
});
