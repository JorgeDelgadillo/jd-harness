/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@jd/contracts";
import { Composer } from "./Composer";

afterEach(cleanup);

const model: ModelInfo = {
  id: "claude-sonnet-5-5",
  name: "Sonnet 5.5",
  contextLength: 100_000,
  inputPricePerMTok: 2,
  outputPricePerMTok: 10,
};

function setup(turnActive = false) {
  const props = {
    turnActive,
    onSend: vi.fn(),
    onAbort: vi.fn(),
    provider: "anthropic",
    model: model.id,
    models: [model],
    activeBackend: "native" as const,
    opencodeModel: "",
    opencodeModels: [],
    permissionMode: "ask" as const,
    onSelectModel: vi.fn(),
    onSelectOpenCodeModel: vi.fn(),
    onTogglePermission: vi.fn(),
    onExport: vi.fn(),
  };
  render(<Composer {...props} />);
  return props;
}

describe("Composer workspace controls", () => {
  it("preserves prompt submission and exposes permission, export, and model controls", () => {
    const props = setup();

    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Implement the selected layout" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(props.onSend).toHaveBeenCalledWith("Implement the selected layout");

    fireEvent.click(screen.getByRole("button", { name: "Ask permissions" }));
    expect(props.onTogglePermission).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Export session" }));
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect(props.onExport).toHaveBeenCalledWith("markdown");

    fireEvent.click(screen.getByTitle("Change model"));
    fireEvent.click(screen.getByRole("button", { name: /Sonnet 5.5/ }));
    expect(props.onSelectModel).toHaveBeenCalledWith(model.id);
  });

  it("uses the CLI model list and keeps approval settings separate", () => {
    const props = setup();
    cleanup();
    const select = vi.fn();
    render(
      <Composer
        {...props}
        activeBackend="codex"
        permissionMode="auto"
        cliStatus={{
          available: true,
          authenticated: true,
          version: "1",
          models: [{ ...model, id: "cli", name: "CLI model" }],
          error: null,
        }}
        onSelectCliModel={select}
      />,
    );
    expect(screen.getByText("CLI permissions")).toBeTruthy();
    expect(screen.queryByText("Auto-approve: ON")).toBeNull();
    fireEvent.click(screen.getByTitle("Change model"));
    expect(screen.getByText("CLI default")).toBeTruthy();
    fireEvent.click(screen.getByText("CLI model"));
    expect(select).toHaveBeenCalledWith("cli");
    expect(props.onSelectModel).not.toHaveBeenCalled();
  });

  it("keeps drafts and routes to Connections when Claude Code needs login", () => {
    const props = setup();
    cleanup();
    const open = vi.fn();
    render(
      <Composer
        {...props}
        activeBackend="claude"
        cliStatus={{ available: true, authenticated: false, version: "1", models: [], error: null }}
        onOpenConnections={open}
      />,
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Draft" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty("disabled", true);
    expect(props.onSend).not.toHaveBeenCalled();
    expect(box).toHaveProperty("value", "Draft");
    fireEvent.click(screen.getByText(/Sign in required/));
    expect(open).toHaveBeenCalledOnce();
  });

  it("preserves abort while a turn is active", () => {
    const props = setup(true);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(props.onAbort).toHaveBeenCalledOnce();
  });

  it("shows the existing auto-approve warning state", () => {
    const props = setup();
    cleanup();
    render(<Composer {...props} permissionMode="auto" />);
    expect(screen.getByRole("button", { name: "Auto-approve: ON" })).toBeTruthy();
  });
});
