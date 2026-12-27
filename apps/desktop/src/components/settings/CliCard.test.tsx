/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CliCard } from "./CliCard";

afterEach(cleanup);

it("shows terminal login instructions until the account is connected", () => {
  const props = {
    backend: "claude" as const,
    selected: false,
    onRefresh: vi.fn(),
    onSelect: vi.fn(),
  };
  const status = { available: true, authenticated: false, version: "2", models: [], error: null };
  const { rerender } = render(<CliCard {...props} status={status} />);
  expect(screen.getByText("claude auth login")).toBeTruthy();
  expect(screen.queryByText("Use Claude Code")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh Claude Code" }));
  expect(props.onRefresh).toHaveBeenCalledOnce();
  expect(props.onSelect).not.toHaveBeenCalled();
  rerender(<CliCard {...props} status={{ ...status, authenticated: true }} />);
  expect(screen.queryByText("claude auth login")).toBeNull();
  fireEvent.click(screen.getByText("Use Claude Code"));
  expect(props.onSelect).toHaveBeenCalledOnce();
});

it("explains how to verify a fresh Antigravity process independently of open terminals", () => {
  render(
    <CliCard
      backend="antigravity"
      selected={false}
      status={{ available: true, authenticated: false, version: "1.6.1", models: [], error: null }}
      onSelect={vi.fn()}
      onRefresh={vi.fn()}
    />,
  );
  expect(screen.getByText("agy login --status")).toBeTruthy();
  expect(screen.getByText("agy login")).toBeTruthy();
  expect(screen.queryByText("Use Google Antigravity")).toBeNull();
});
