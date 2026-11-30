import type { PermissionEffect, PermissionRule } from "@jd/contracts";

type ToolInput = Record<string, unknown>;

/**
 * Baseline posture: read-only inspection is allowed, anything with
 * side effects asks first. User "remember" decisions are appended as
 * project-scoped rules and override defaults (last match wins), except
 * that an explicit deny always wins.
 */
export const DEFAULT_RULES: PermissionRule[] = [
  { tool: "read_file", pattern: null, effect: "allow", scope: "global", createdAt: "" },
  { tool: "read_artifact", pattern: null, effect: "allow", scope: "global", createdAt: "" },
  { tool: "grep", pattern: null, effect: "allow", scope: "global", createdAt: "" },
  { tool: "glob", pattern: null, effect: "allow", scope: "global", createdAt: "" },
  { tool: "web_fetch", pattern: null, effect: "ask", scope: "global", createdAt: "" },
  { tool: "write_file", pattern: null, effect: "ask", scope: "global", createdAt: "" },
  { tool: "edit_file", pattern: null, effect: "ask", scope: "global", createdAt: "" },
  { tool: "bash", pattern: null, effect: "ask", scope: "global", createdAt: "" },
];

export class PermissionEngine {
  private readonly rules: PermissionRule[];

  constructor(userRules: PermissionRule[]) {
    this.rules = [...DEFAULT_RULES, ...userRules];
  }

  decide(tool: string, input: ToolInput): PermissionEffect {
    let effect: PermissionEffect = "ask";
    let denied = false;
    for (const rule of this.rules) {
      if (rule.tool !== "*" && rule.tool !== tool) continue;
      if (
        rule.pattern != null &&
        !argMatches(rule.tool === "*" ? tool : rule.tool, rule.pattern, input)
      ) {
        continue;
      }
      if (rule.effect === "deny") denied = true;
      effect = rule.effect;
    }
    return denied ? "deny" : effect;
  }
}

/**
 * A rule with a pattern only matches tools whose relevant argument
 * falls under the prefix. Pattern rules for tools without a known
 * argument surface are ignored.
 */
function argMatches(tool: string, pattern: string, input: ToolInput): boolean {
  switch (tool) {
    case "bash":
      return (
        String(input["command"] ?? "") === pattern ||
        String(input["command"] ?? "").startsWith(`${pattern} `)
      );
    case "write_file":
    case "edit_file":
      return pathMatches(String(input["path"] ?? ""), pattern);
    case "web_fetch":
      return originMatches(String(input["url"] ?? ""), pattern);
    default:
      return false;
  }
}

/** A path rule matches the exact path or anything under it on a separator. */
function pathMatches(target: string, pattern: string): boolean {
  const normalizedTarget = target.replaceAll("\\", "/");
  const normalizedPattern = pattern.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalizedTarget === normalizedPattern) return true;
  return normalizedTarget.startsWith(`${normalizedPattern}/`);
}

/** URL rules are stored as origins; compare origins instead of raw prefixes. */
function originMatches(target: string, pattern: string): boolean {
  try {
    return new URL(target).origin === new URL(pattern).origin;
  } catch {
    return false;
  }
}

/**
 * Turns a "remember this decision" into a persistent, project-scoped
 * rule: full command for bash, the path for file tools, the origin for
 * web fetches.
 */
export function buildRememberRule(
  tool: string,
  input: ToolInput,
  effect: "allow" | "deny",
  createdAt: string,
): PermissionRule {
  switch (tool) {
    case "bash":
      return { tool, pattern: String(input["command"] ?? ""), effect, scope: "project", createdAt };
    case "write_file":
    case "edit_file":
      return { tool, pattern: String(input["path"] ?? ""), effect, scope: "project", createdAt };
    case "web_fetch":
      return { tool, pattern: safeOrigin(input["url"]), effect, scope: "project", createdAt };
    default:
      return { tool, pattern: null, effect, scope: "project", createdAt };
  }
}

function safeOrigin(url: unknown): string | null {
  try {
    return new URL(String(url)).origin;
  } catch {
    return null;
  }
}
