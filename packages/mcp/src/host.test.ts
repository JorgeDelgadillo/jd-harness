import { describe, expect, it, vi } from "vitest";
import { UnauthorizedError } from "@modelcontextprotocol/client";
import type { McpElicitationRequest, McpServerStatus } from "@jd/contracts";
import {
  McpHost,
  prefixedName,
  validateServerConfig,
  type ClientHooks,
  type McpClientLike,
  type McpToolDescriptor,
} from "./host";

function status(name: string, state: McpServerStatus["state"], toolCount: number): McpServerStatus {
  return {
    name,
    transport: "stdio",
    state,
    error: null,
    toolCount,
    authUrl: null,
  };
}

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
      if (params.name === "boom")
        return { content: [{ type: "text", text: "bad" }], isError: true };
      return { content: [{ type: "text", text: `called ${params.name}` }] };
    },
    async close() {
      onClose?.();
    },
  };
}

describe("validateServerConfig", () => {
  it("accepts sane stdio names and commands", () => {
    expect(() => validateServerConfig("demo", { command: "node", args: ["x.js"] })).not.toThrow();
  });

  it("accepts HTTP URLs and rejects invalid ones", () => {
    expect(() => validateServerConfig("remote", { url: "https://example.com/mcp" })).not.toThrow();
    expect(() => validateServerConfig("remote", { url: "not a url" })).toThrow(/not a valid URL/);
    expect(() => validateServerConfig("remote", { url: "file:///etc/passwd" })).toThrow(
      /http or https/,
    );
    expect(() =>
      validateServerConfig("remote", { url: "https://example.com/mcp", auth: "oauth" }),
    ).not.toThrow();
    expect(() =>
      validateServerConfig("remote", {
        url: "https://example.com/mcp",
        clientMetadataUrl: "http://example.com/client.json",
      }),
    ).toThrow(/HTTPS/);
  });

  it("rejects bad names and empty commands", () => {
    expect(() => validateServerConfig("Bad Name", { command: "node" })).toThrow(
      /invalid server name/,
    );
    expect(() => validateServerConfig("demo", { command: "  " })).toThrow(
      /command must not be empty/,
    );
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

    expect(host.list()).toEqual([status("demo", "connected", 1)]);
    const tool = host.tools().get(prefixedName("demo", "echo"));
    expect(tool).toBeDefined();
    expect(tool?.description).toBe("echoes");

    const result = await tool!.execute(
      { text: "hi" },
      { workdir: "/w", signal: new AbortController().signal },
    );
    expect(result).toEqual({ content: "called echo", isError: false });
    expect(calls).toEqual([{ name: "echo", arguments: { text: "hi" } }]);

    // starting → connected (toolCount applied after the connected patch)
    expect(statuses.map((s) => s.state)).toEqual(["starting", "connected", "connected"]);
  });

  it("avoids ambiguous tool names across servers", async () => {
    const host = new McpHost({
      servers: { a: { command: "node" }, a__b: { command: "node" } },
      factory: async (name) => fakeClient([{ name: name === "a" ? "b__c" : "c" }], []),
    });
    await host.start();

    expect(host.tools().has(prefixedName("a", "b__c"))).toBe(true);
    expect(host.tools().has(`${prefixedName("a__b", "c")}__2`)).toBe(true);
    expect(host.tools().size).toBe(2);
  });

  it("surfaces tool errors as isError results", async () => {
    const host = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async () => fakeClient([{ name: "boom" }], []),
    });
    await host.start();
    const tool = host.tools().get(prefixedName("demo", "boom"));
    const result = await tool!.execute({}, { workdir: "/w", signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    expect(result.content).toBe("bad");
  });

  it("does not start an MCP call after the turn is aborted", async () => {
    const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const host = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async () => fakeClient([{ name: "echo" }], calls),
    });
    await host.start();
    const tool = host.tools().get(prefixedName("demo", "echo"));
    const controller = new AbortController();
    controller.abort();
    const result = await tool!.execute(
      { text: "hi" },
      { workdir: "/w", signal: controller.signal },
    );
    expect(result).toEqual({ content: "MCP call cancelled", isError: true });
    expect(calls).toEqual([]);
  });

  it("closes a client when listing its tools fails", async () => {
    const closed = vi.fn();
    const host = new McpHost({
      servers: { broken: { command: "node" } },
      factory: async () => ({
        async listTools() {
          throw new Error("list failed");
        },
        async callTool() {
          return { content: [] };
        },
        async close() {
          closed();
        },
      }),
    });
    await host.start();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(host.list()[0]?.state).toBe("failed");
    expect(host.list()[0]?.error).toBe("list failed");
  });

  it("marks failed connections with the error and no tools", async () => {
    const host = new McpHost({
      servers: { broken: { command: "node" } },
      factory: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    await host.start();
    expect(host.list()).toEqual([{ ...status("broken", "failed", 0), error: "spawn ENOENT" }]);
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
    let hooks: ClientHooks | null = null;
    const host = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async (_name, _config, h) => {
        hooks = h;
        return fakeClient([{ name: "echo" }], []);
      },
    });
    await host.start();
    expect(host.tools().has(prefixedName("demo", "echo"))).toBe(true);

    hooks!.onToolsChanged([{ name: "echo" }, { name: "now" }]);
    expect(host.tools().has(prefixedName("demo", "now"))).toBe(true);
    expect(host.list()[0]?.toolCount).toBe(2);
  });

  it("exposes HTTP transport and marks OAuth servers as auth_required", async () => {
    const host = new McpHost({
      servers: { remote: { url: "https://example.com/mcp", auth: "oauth" } },
      oauthCallbackPort: 0,
      factory: async (_name, _config, hooks) => {
        hooks.onAuthorizationRequired({
          url: "https://example.com/authorize?state=s1",
          state: "s1",
          finishAuth: async () => undefined,
        });
        throw new UnauthorizedError("login required");
      },
    });

    await host.start();

    expect(host.list()).toEqual([
      {
        name: "remote",
        transport: "http",
        state: "auth_required",
        error: null,
        toolCount: 0,
        authUrl: "https://example.com/authorize?state=s1",
      },
    ]);
    expect(host.tools().size).toBe(0);
    await host.stopAll();
  });

  it("round-trips an elicitation request through the UI hook", async () => {
    const requests: McpElicitationRequest[] = [];

    const host: McpHost = new McpHost({
      servers: { demo: { command: "node" } },
      factory: async (_name, _config, hooks) => {
        return {
          async listTools() {
            return { tools: [{ name: "confirm" }] };
          },
          async callTool(params) {
            const result = await hooks.onElicitation(
              {
                message: "Really?",
                mode: "form",
                requestedSchema: {
                  type: "object",
                  properties: { confirm: { type: "boolean" } },
                  required: ["confirm"],
                },
                url: null,
                elicitationId: null,
              },
              new AbortController().signal,
            );
            if (result.action !== "accept") {
              return { content: [{ type: "text", text: "declined" }], isError: true };
            }
            return {
              content: [
                { type: "text", text: `${params.name}:${String(result.content?.confirm)}` },
              ],
            };
          },
          async close() {},
        };
      },
    });
    host.onElicitation((request) => {
      requests.push(request);
      setTimeout(() => {
        host.respondElicitation({
          requestId: request.requestId,
          action: "accept",
          content: { confirm: true },
        });
      }, 0);
    });

    await host.start();
    const tool = host.tools().get(prefixedName("demo", "confirm"));
    const result = await tool!.execute({}, { workdir: "/w", signal: new AbortController().signal });

    expect(result).toEqual({ content: "confirm:true", isError: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.message).toBe("Really?");
    await host.stopAll();
  });
});
