/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarFooter } from "./SidebarFooter";

afterEach(cleanup);

function setup(coreDied = false) {
  const props = {
    provider: "anthropic",
    activeBackend: "native" as const,
    mcpServers: [
      {
        name: "demo",
        transport: "stdio" as const,
        state: "connected" as const,
        error: null,
        toolCount: 4,
        authUrl: null,
      },
    ],
    coreDied,
    onSelectBackend: vi.fn(),
    onSelectProvider: vi.fn(),
    onOpenSettings: vi.fn(),
    onRestartCore: vi.fn(),
  };
  render(<SidebarFooter {...props} />);
  return props;
}

describe("SidebarFooter connection controls", () => {
  it("preserves backend, provider, MCP, and settings actions", () => {
    const props = setup();

    fireEvent.change(screen.getByLabelText("Agent backend"), {
      target: { value: "opencode" },
    });
    expect(props.onSelectBackend).toHaveBeenCalledWith("opencode");
    for (const [label, value] of [
      ["Codex", "codex"],
      ["Claude Code", "claude"],
      ["Google Antigravity", "antigravity"],
    ] as const) {
      expect(screen.getByRole("option", { name: label })).toHaveProperty("value", value);
      fireEvent.change(screen.getByLabelText("Agent backend"), { target: { value } });
      expect(props.onSelectBackend).toHaveBeenLastCalledWith(value);
    }

    fireEvent.change(screen.getByLabelText("Native provider"), {
      target: { value: "openrouter" },
    });
    expect(props.onSelectProvider).toHaveBeenCalledWith("openrouter");

    fireEvent.click(screen.getByRole("button", { name: "MCP 1/1" }));
    expect(props.onOpenSettings).toHaveBeenCalledWith("mcp");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(props.onOpenSettings).toHaveBeenCalledWith("connections");
    expect(screen.getByText("Core healthy")).toBeTruthy();
  });

  it("offers core recovery when offline", () => {
    const props = setup(true);
    fireEvent.click(screen.getByRole("button", { name: "Restart core" }));
    expect(props.onRestartCore).toHaveBeenCalledOnce();
  });
});
