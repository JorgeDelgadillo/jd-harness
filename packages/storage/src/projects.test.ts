import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Storage } from "./index";

const storages: Storage[] = [];
const now = "2026-11-26T00:00:00.000Z";

function makeStorage(databasePath?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "jd-projects-"));
  const storage = new Storage(databasePath ?? path.join(dir, "db.sqlite"));
  storages.push(storage);
  return storage;
}

afterEach(() => {
  for (const storage of storages.splice(0)) storage.close();
});

describe("Project persistence", () => {
  it("owns sessions through projectId and derives their workdir", () => {
    const storage = makeStorage();
    const project = storage.createProject({
      id: "p1",
      name: "Harness",
      workdir: "/work/jd-harness",
      now,
    });
    const session = storage.createSession({ id: "s1", projectId: project.id, now });

    expect(session).toMatchObject({
      id: "s1",
      projectId: "p1",
      workdir: "/work/jd-harness",
    });
    expect(storage.getProject("p1")).toEqual(project);
    expect(storage.getProjectByWorkdir("/work/jd-harness")).toEqual(project);
    expect(storage.listProjects().map((candidate) => candidate.id)).toEqual(["p1"]);
    expect(storage.getSession("s1")).toEqual(session);
  });

  it("deletes a project and cascades its sessions and messages", () => {
    const storage = makeStorage();
    storage.createProject({ id: "p1", name: "Harness", workdir: "/work/a", now });
    storage.createSession({ id: "s1", projectId: "p1", now });
    storage.appendMessage({
      id: "m1",
      sessionId: "s1",
      role: "user",
      content: [{ type: "text", text: "keep this scoped" }],
      createdAt: now,
      usage: null,
    });

    storage.deleteProject("p1");

    expect(storage.getProject("p1")).toBeNull();
    expect(storage.getSession("s1")).toBeNull();
    expect(storage.listMessages("s1")).toEqual([]);
  });

  it("migrates legacy sessions into distinct projects without losing messages", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "jd-projects-migration-"));
    const databasePath = path.join(dir, "legacy.sqlite");
    const legacy = new Database(databasePath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '5');
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workdir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        backend TEXT NOT NULL DEFAULT 'native',
        opencode_session_id TEXT
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        usage TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO sessions VALUES
        ('s1', 'First', '/work/a', 't1', 't1', 'native', NULL),
        ('s2', 'Second', '/work/a', 't2', 't2', 'native', NULL),
        ('s3', 'Other', '/work/b', 't3', 't3', 'opencode', 'oc1');
      INSERT INTO messages VALUES
        ('m1', 's1', 'user', '[{"type":"text","text":"preserved"}]', NULL, 't4');
    `);
    legacy.close();

    const storage = makeStorage(databasePath);
    expect(
      storage
        .listProjects()
        .map((project) => project.workdir)
        .sort(),
    ).toEqual(["/work/a", "/work/b"]);

    const first = storage.getSession("s1");
    const second = storage.getSession("s2");
    const other = storage.getSession("s3");
    expect(first?.projectId).toBe(second?.projectId);
    expect(other?.projectId).not.toBe(first?.projectId);
    expect(first?.workdir).toBe("/work/a");
    expect(other?.workdir).toBe("/work/b");
    expect(storage.listMessages("s1")[0]?.content).toEqual([{ type: "text", text: "preserved" }]);
  });
});
