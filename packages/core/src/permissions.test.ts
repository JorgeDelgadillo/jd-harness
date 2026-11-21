import { describe, expect, it } from "vitest";
import type { PermissionRule } from "@jd/contracts";
import { buildRememberRule, PermissionEngine } from "./permissions";

const rule = (partial: Partial<PermissionRule>): PermissionRule => ({
  tool: "*",
  pattern: null,
  effect: "ask",
  scope: "global",
  createdAt: "t",
  ...partial,
});

describe("permission engine", () => {
  it("allows read-only tools by default", () => {
    const engine = new PermissionEngine([]);
    expect(engine.decide("read_file", { path: "src/a.ts" })).toBe("allow");
    expect(engine.decide("grep", { pattern: "x" })).toBe("allow");
    expect(engine.decide("glob", { pattern: "**/*.ts" })).toBe("allow");
  });

  it("asks before side-effecting tools by default", () => {
    const engine = new PermissionEngine([]);
    expect(engine.decide("bash", { command: "ls" })).toBe("ask");
    expect(engine.decide("write_file", { path: "a.txt", content: "x" })).toBe("ask");
    expect(engine.decide("edit_file", { path: "a.txt", oldString: "a", newString: "b" })).toBe(
      "ask",
    );
    expect(engine.decide("web_fetch", { url: "https://example.com" })).toBe("ask");
    expect(engine.decide("unknown_tool", {})).toBe("ask");
  });

  it("user rules override defaults, but an explicit deny always wins", () => {
    const engine = new PermissionEngine([rule({ tool: "bash", effect: "deny" })]);
    expect(engine.decide("bash", { command: "ls" })).toBe("deny");
    expect(engine.decide("read_file", { path: "x" })).toBe("allow");

    const allowAfterDeny = new PermissionEngine([
      rule({ tool: "bash", effect: "deny" }),
      rule({ tool: "bash", effect: "allow" }),
    ]);
    expect(allowAfterDeny.decide("bash", { command: "ls" })).toBe("deny");

    const denyAfterAllow = new PermissionEngine([
      rule({ tool: "bash", effect: "allow" }),
      rule({ tool: "bash", effect: "deny" }),
    ]);
    expect(denyAfterAllow.decide("bash", { command: "ls" })).toBe("deny");
  });

  it("bash prefix rules match on token boundaries only", () => {
    const engine = new PermissionEngine([
      rule({ tool: "bash", pattern: "npm test", effect: "allow", scope: "project" }),
    ]);
    expect(engine.decide("bash", { command: "npm test" })).toBe("allow");
    expect(engine.decide("bash", { command: "npm test -- --watch" })).toBe("allow");
    expect(engine.decide("bash", { command: "npm tests" })).toBe("ask");
    expect(engine.decide("bash", { command: "npm run build" })).toBe("ask");
  });

  it("path prefix rules scope file tools on separator boundaries", () => {
    const engine = new PermissionEngine([
      rule({ tool: "edit_file", pattern: "src/", effect: "allow", scope: "project" }),
    ]);
    expect(engine.decide("edit_file", { path: "src/a.ts", oldString: "a", newString: "b" })).toBe(
      "allow",
    );
    expect(engine.decide("edit_file", { path: "docs/a.md", oldString: "a", newString: "b" })).toBe(
      "ask",
    );
    expect(engine.decide("edit_file", { path: "src2/a.ts", oldString: "a", newString: "b" })).toBe(
      "ask",
    );
    expect(engine.decide("write_file", { path: "src/a.ts", content: "x" })).toBe("ask");
  });

  it("URL rules compare origins instead of raw prefixes", () => {
    const engine = new PermissionEngine([
      rule({
        tool: "web_fetch",
        pattern: "https://example.com",
        effect: "allow",
        scope: "project",
      }),
    ]);
    expect(engine.decide("web_fetch", { url: "https://example.com/a" })).toBe("allow");
    expect(engine.decide("web_fetch", { url: "https://example.com.evil.test/a" })).toBe("ask");
    expect(engine.decide("web_fetch", { url: "https://other.test/a" })).toBe("ask");
  });

  it("wildcard rules apply to every tool", () => {
    const engine = new PermissionEngine([rule({ tool: "*", effect: "deny" })]);
    expect(engine.decide("bash", { command: "ls" })).toBe("deny");
    expect(engine.decide("read_file", { path: "x" })).toBe("deny");
  });

  it("builds project-scoped remember rules per tool surface", () => {
    const bash = buildRememberRule("bash", { command: "npm test" }, "allow", "t1");
    expect(bash).toEqual(
      rule({
        tool: "bash",
        pattern: "npm test",
        effect: "allow",
        scope: "project",
        createdAt: "t1",
      }),
    );

    const edit = buildRememberRule("edit_file", { path: "src/a.ts" }, "allow", "t2");
    expect(edit?.pattern).toBe("src/a.ts");

    const web = buildRememberRule("web_fetch", { url: "https://example.com/a" }, "allow", "t3");
    expect(web?.pattern).toBe("https://example.com");

    const fallback = buildRememberRule("grep", { pattern: "x" }, "deny", "t4");
    expect(fallback?.pattern).toBeNull();
  });
});
