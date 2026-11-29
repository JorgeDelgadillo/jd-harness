import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextReport, CoreEvent } from "@jd/contracts";
import { ScriptedProvider, messageDone, textDelta, type ScriptedEvents } from "@jd/providers";
import { Storage } from "@jd/storage";
import { Engine, defaultEngineConfig } from "./engine";
import { discoverSkills, loadSkillDocument } from "./skills";
import { MemorySecrets, type Tool } from "./types";

function writeSkill(
  workdir: string,
  id: string,
  options: {
    name?: string;
    description?: string;
    body: string;
    references?: Record<string, string>;
    scripts?: Record<string, string>;
  },
) {
  const dir = path.join(workdir, ".agents", "skills", id);
  mkdirSync(dir, { recursive: true });
  const frontmatter = [
    "---",
    ...(options.name ? [`name: ${options.name}`] : []),
    ...(options.description ? [`description: ${options.description}`] : []),
    "---",
    "",
    options.body,
  ].join("\n");
  writeFileSync(path.join(dir, "SKILL.md"), frontmatter, "utf8");

  if (options.references) {
    const refDir = path.join(dir, "references");
    mkdirSync(refDir, { recursive: true });
    for (const [name, content] of Object.entries(options.references)) {
      writeFileSync(path.join(refDir, name), content, "utf8");
    }
  }
  if (options.scripts) {
    const scriptsDir = path.join(dir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    for (const [name, content] of Object.entries(options.scripts)) {
      writeFileSync(path.join(scriptsDir, name), content, "utf8");
    }
  }
}

function setup(workdir: string, script: ScriptedEvents[]) {
  const storage = new Storage(":memory:");
  const provider = new ScriptedProvider(script);
  const tools = new Map<string, Tool>([
    [
      "read_file",
      {
        name: "read_file",
        description: "Read a workspace file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        execute: async () => ({ content: "ok", isError: false }),
      },
    ],
  ]);
  const engine = new Engine({
    storage,
    provider,
    tools,
    secrets: new MemorySecrets([["anthropic_api_key", "test-key"]]),
    config: {
      ...defaultEngineConfig("skills-model"),
      inspectContext: true,
      now: () => "2026-11-28T00:00:00.000Z",
    },
    defaultWorkdir: workdir,
  });
  const events: CoreEvent[] = [];
  engine.onEvent((event) => events.push(event));
  const session = engine.createSession({ workdir });
  return { engine, provider, events, session, storage };
}

async function waitForTurn(events: CoreEvent[], count: number) {
  const deadline = Date.now() + 5_000;
  while (events.filter((event) => event.event === "turn.completed").length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for turn ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Phase 3 — Native lazy skills", () => {
  it("handles zero available skills without injecting skill metadata or bodies", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "jd-skills-zero-"));
    const { engine, provider, events, session } = setup(workdir, [
      [textDelta("done"), messageDone(3, 1)],
    ]);

    expect(engine.listSkills({ sessionId: session.id })).toEqual({
      skills: [],
      activeSkillIds: [],
    });

    engine.sendMessage({ sessionId: session.id, content: "Hello" });
    await waitForTurn(events, 1);

    expect(provider.requests[0]?.system).not.toContain("Available workspace skills");
    const report = (
      events.find((event) => event.event === "context.inspected")?.params as {
        report: ContextReport;
      }
    ).report;
    expect(report.categories.activeSkills).toEqual({ tokens: 0, chars: 0, count: 0 });
  });

  it("includes only metadata when inactive, injects body on activation, and removes body on deactivation", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "jd-skills-one-"));
    const bodyMarker = "DETAILED_PROCEDURAL_BODY_FOR_MIGRATIONS_ONLY";
    const refSecret = "LAZY_REFERENCE_CONTENT_MUST_NOT_BE_PRELOADED";
    const scriptSecret = "LAZY_SCRIPT_CONTENT_MUST_NOT_BE_PRELOADED";

    writeSkill(workdir, "db-migrations", {
      name: "DB Migrations",
      description: "Safe SQLite migration checklist",
      body: bodyMarker,
      references: { "checklist.md": refSecret },
      scripts: { "verify.sh": scriptSecret },
    });

    const { engine, provider, events, session } = setup(workdir, [
      [textDelta("turn1"), messageDone(3, 1)],
      [textDelta("turn2"), messageDone(3, 1)],
      [textDelta("turn3"), messageDone(3, 1)],
    ]);

    // Turn 1: inactive — metadata only, no body, no supporting file contents
    engine.sendMessage({ sessionId: session.id, content: "Step 1" });
    await waitForTurn(events, 1);
    const req1 = provider.requests[0]!;
    expect(req1.system).toContain("db-migrations (DB Migrations): Safe SQLite migration checklist");
    expect(req1.system).not.toContain(bodyMarker);
    expect(req1.system).not.toContain(refSecret);
    expect(req1.system).not.toContain(scriptSecret);

    // Turn 2: explicitly activated — body included + lazy file paths listed (not contents!)
    engine.setSessionSkill({ sessionId: session.id, skillId: "db-migrations", active: true });
    engine.sendMessage({ sessionId: session.id, content: "Step 2" });
    await waitForTurn(events, 2);
    const req2 = provider.requests[1]!;
    expect(req2.system).toContain(bodyMarker);
    expect(req2.system).toContain(".agents/skills/db-migrations/references/checklist.md");
    expect(req2.system).toContain(".agents/skills/db-migrations/scripts/verify.sh");
    expect(req2.system).not.toContain(refSecret);
    expect(req2.system).not.toContain(scriptSecret);

    // Branching preserves active skills
    const { session: branched } = engine.branchSession({ sessionId: session.id });
    expect(engine.listSkills({ sessionId: branched.id }).activeSkillIds).toEqual(["db-migrations"]);

    // Turn 3: deactivated — body removed from next provider request
    engine.setSessionSkill({ sessionId: session.id, skillId: "db-migrations", active: false });
    engine.sendMessage({ sessionId: session.id, content: "Step 3" });
    await waitForTurn(events, 3);
    const req3 = provider.requests[2]!;
    expect(req3.system).not.toContain(bodyMarker);
    expect(req3.system).toContain("db-migrations (DB Migrations)");

    const reports = events
      .filter((event) => event.event === "context.inspected")
      .map((event) => (event.params as { report: ContextReport }).report);
    expect(reports[0]!.categories.activeSkills).toEqual({ tokens: 0, chars: 0, count: 0 });
    expect(reports[1]!.categories.activeSkills.count).toBe(1);
    expect(reports[1]!.categories.activeSkills.tokens).toBeGreaterThan(0);
    expect(reports[2]!.categories.activeSkills).toEqual({ tokens: 0, chars: 0, count: 0 });
  });

  it("does not inject twenty skill bodies when twenty skills are installed", async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "jd-skills-twenty-"));
    for (let index = 1; index <= 20; index += 1) {
      const id = `skill-${String(index).padStart(2, "0")}`;
      writeSkill(workdir, id, {
        name: `Skill ${index}`,
        description: `Short summary ${index}`,
        body: `UNIQUE_BODY_MARKER_${id} ${"procedure ".repeat(40)}`,
      });
    }

    const { engine, provider, events, session } = setup(workdir, [
      [textDelta("turn1"), messageDone(3, 1)],
      [textDelta("turn2"), messageDone(3, 1)],
    ]);

    expect(engine.listSkills({ sessionId: session.id }).skills).toHaveLength(20);

    // Turn 1: none active — zero bodies injected
    engine.sendMessage({ sessionId: session.id, content: "No skills active" });
    await waitForTurn(events, 1);
    const req1 = provider.requests[0]!;
    for (let index = 1; index <= 20; index += 1) {
      const id = `skill-${String(index).padStart(2, "0")}`;
      expect(req1.system).not.toContain(`UNIQUE_BODY_MARKER_${id}`);
    }

    // Turn 2: activate only skill-07 — only its body enters the request
    engine.setSessionSkill({ sessionId: session.id, skillId: "skill-07", active: true });
    engine.sendMessage({ sessionId: session.id, content: "One skill active" });
    await waitForTurn(events, 2);
    const req2 = provider.requests[1]!;
    expect(req2.system).toContain("UNIQUE_BODY_MARKER_skill-07");
    for (let index = 1; index <= 20; index += 1) {
      if (index === 7) continue;
      const id = `skill-${String(index).padStart(2, "0")}`;
      expect(req2.system).not.toContain(`UNIQUE_BODY_MARKER_${id}`);
    }
  });

  it("rejects unknown skills and ignores symlinked skills escaping the workspace", () => {
    const workdir = mkdtempSync(path.join(tmpdir(), "jd-skills-escape-"));
    const outside = mkdtempSync(path.join(tmpdir(), "jd-skills-outside-"));
    writeFileSync(path.join(outside, "SKILL.md"), "---\nname: Escape\n---\nSECRET", "utf8");

    const escapedDir = path.join(workdir, ".agents", "skills", "escaped");
    mkdirSync(escapedDir, { recursive: true });
    symlinkSync(path.join(outside, "SKILL.md"), path.join(escapedDir, "SKILL.md"));

    expect(discoverSkills(workdir)).toEqual([]);
    expect(loadSkillDocument(workdir, "escaped")).toBeNull();

    const { engine, session } = setup(workdir, []);
    expect(() =>
      engine.setSessionSkill({ sessionId: session.id, skillId: "escaped", active: true }),
    ).toThrow(/unknown workspace skill/i);
  });
});
