/** @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatus } from "@jd/contracts";
import { coreCall } from "../api";
import { ChangesView } from "./ChangesView";

vi.mock("../api", () => ({ coreCall: vi.fn() }));

const status: GitStatus = {
  available: true,
  isRepo: true,
  branch: "main",
  files: [],
  error: null,
};

const coreCallMock = coreCall as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  coreCallMock.mockReset();
  coreCallMock.mockResolvedValue({ status });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ChangesView", () => {
  it("refreshes git status while it stays mounted", async () => {
    render(<ChangesView sessionId="s1" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(coreCallMock.mock.calls.filter(([method]) => method === "git.status")).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(coreCallMock.mock.calls.filter(([method]) => method === "git.status")).toHaveLength(2);
  });
});
