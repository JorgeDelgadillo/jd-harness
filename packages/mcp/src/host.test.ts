import { describe, expect, it, vi } from "vitest";
import type { McpServerStatus } from "@jd/contracts";
import {
  McpHost,
  prefixedName,
  validateServerConfig,
  type McpClientLike,
  type McpToolDescriptor,
} from "./host";

function fakeClient(
  tools: McpToolDescriptor[],
  calls: Array<{ name: string; arguments?: Record<string, unknown> }>,
  onClose?: () => void,
): McpClientLike {
  return {
    async listTools() {
      return { tools };
    },
    async callTool(params) {
      calls.push(params);
      if (params.name === "boom") return { content: [{ type: "text", text: "bad" }], isError: true };
      return { content: [{ type: "text", text: `called ${params.name}` }] };
    },
    async close() {
      onClose?.();
    },
  };
}

describe("validateServerConfig", () => {
  it("accepts sane names and commands", () => {
    expect(() => validateServerConfig("demo", { command: "node", args: ["x.js"] })).not.toThrow();
  });

  it("rejects bad names and empty commands", () => {
    expect(() => validateServerConfig("Bad Name", { command: "node" })).toThrow(/invalid server name/);
    expect(() => validateServerConfig("demo", { command: "  " })).toThrow(/command must not be empty/);
  });
});

describe("McpHost", () => {
  it("connects, prefixes tools, and routes calls with the original name", async () => {
    const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const statuses: McpServerStatus[] = [];
    const host = new McpHost({
      servers: { demo: { command: "node", args: ["demo.js"] } },
      factory: async () => fakeClient([{ name: "echo", description: "echoes" }], calls),
    });
    host.onStatus((status) => statuses.push(status));

    await host.start();

    expect(host.list()).toEqual([
      { name: "demo", state: "connected", error: null, toolCount: 1 },
    ]);
    const tool = host.tools().get(prefixedName("demo", "echo"));
    expect(tool).toBeDefined();
    expect(tool?.description).toBe("echoes");

    const result = await tool!.execute({ text: "hi" }, { workdir: "/w", signal: new AbortController().signal });
    expect(result).toEqual({ content: "called echo", isError: false });
    expect(calls).toEqual([{ name: "echo", arguments: { text: "hi" } }]);

    // starting → connected (toolCount applied before the connected patch)
    expect(statuses.map((s) => s.state)).toEqual(["starting", "connected", "connected"]);
  });

  it("surfaces tool errors as isError results", async () => {
    const host = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async () => fakeClient([{ name: "boom" }], []),
    });
    await host.start();
    const tool = host.tools().get("demo_boom");
    const result = await tool!.execute({}, { workdir: "/w", signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    expect(result.content).toBe("bad");
  });

  it("marks failed connections with the error and no tools", async () => {
    const host = new McpHost({
      servers: { broken: { command: "node" } },
      factory: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    await host.start();
    expect(host.list()).toEqual([
      { name: "broken", state: "failed", error: "spawn ENOENT", toolCount: 0 },
    ]);
    expect(host.tools().size).toBe(0);
  });

  it("adds, restarts, and removes servers; persists the config set", async () => {
    const persisted: Array<Record<string, unknown>> = [];
    const closed = vi.fn();
    const host = new McpHost({
      factory: async () => fakeClient([{ name: "echo" }], [], closed),
      onServersChange: (servers) => persisted.push(servers),
    });

    await host.addServer("demo", { command: "node", args: ["a.js"] });
    expect(host.list()[0]?.state).toBe("connected");
    expect(persisted.at(-1)).toEqual({ demo: { command: "node", args: ["a.js"] } });

    await host.restartServer("demo");
    expect(closed).toHaveBeenCalledTimes(1);
    expect(host.list()[0]?.state).toBe("connected");

    await host.removeServer("demo");
    expect(host.list()).toEqual([]);
    expect(host.tools().size).toBe(0);
    expect(persisted.at(-1)).toEqual({});

    await expect(host.addServer("demo", { command: "node" })).resolves.toBeUndefined();
    await expect(host.addServer("demo", { command: "node" })).rejects.toThrow(/already exists/);
  });

  it("refreshes tools when the server reports a list change", async () => {
    let hooks: { onToolsChanged: (tools: McpToolDescriptor[]) => void } | null = null;
    const host = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async (_name, _config, h) => {
        hooks = h;
        return fakeClient([{ name: "echo" }], []);
      },
    });
    await host.start();
    expect(host.tools().has("demo_echo")).toBe(true);

    hooks!.onToolsChanged([{ name: "echo" }, { name: "now" }]);
    expect(host.tools().has("demo_now")).toBe(true);
    expect(host.list()[0]?.toolCount).toBe(2);
  });
});
