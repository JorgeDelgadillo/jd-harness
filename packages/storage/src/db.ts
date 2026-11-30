import Database from "better-sqlite3";

/**
 * Versioned schema migrations. Append a new entry to grow the schema;
 * never edit an applied migration.
 */
const MIGRATIONS: string[] = [
  // v1 — Phase 1 walking skeleton.
  `
  CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL DEFAULT '',
    workdir    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE messages (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT NOT NULL,
    usage      TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX idx_messages_session ON messages (session_id, created_at);

  CREATE TABLE permission_rules (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    scope      TEXT NOT NULL CHECK (scope IN ('global', 'project')),
    tool       TEXT NOT NULL,
    pattern    TEXT,
    effect     TEXT NOT NULL CHECK (effect IN ('allow', 'deny', 'ask')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE usage_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    provider      TEXT NOT NULL,
    model         TEXT NOT NULL,
    input_tokens  INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    created_at    TEXT NOT NULL
  );
  `,
  // v2 — priced usage log (Phase 2 cost breakdown).
  `
  ALTER TABLE usage_log ADD COLUMN input_cost_usd REAL;
  ALTER TABLE usage_log ADD COLUMN output_cost_usd REAL;
  CREATE INDEX idx_usage_session ON usage_log (session_id);
  `,
  // v3 — rolling context summaries (Phase 2 compaction).
  `
  CREATE TABLE session_summaries (
    session_id         TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    through_message_id TEXT NOT NULL,
    summary            TEXT NOT NULL,
    created_at         TEXT NOT NULL
  );
  `,
  // v4 — external agent backends (OpenCode first).
  `
  ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'native';
  ALTER TABLE sessions ADD COLUMN opencode_session_id TEXT;
  `,
  // v5 — last cumulative OpenCode usage per session (for delta accounting).
  `
  CREATE TABLE opencode_usage_state (
    session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    input_tokens  INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cost_usd      REAL NOT NULL
  );
  `,
  // v6 — explicit Project ownership; Session.workdir becomes derived.
  `
  CREATE TABLE projects (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    workdir    TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE sessions_v6 (
    id                  TEXT PRIMARY KEY,
    title               TEXT NOT NULL DEFAULT '',
    project_id          TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    backend             TEXT NOT NULL DEFAULT 'native',
    opencode_session_id TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  );

  INSERT INTO projects (id, name, workdir, created_at, updated_at)
    SELECT lower(hex(randomblob(16))), workdir, workdir, MIN(created_at), MAX(updated_at)
    FROM sessions GROUP BY workdir;

  INSERT INTO sessions_v6
    SELECT s.id, s.title, p.id, s.backend, s.opencode_session_id, s.created_at, s.updated_at
    FROM sessions s JOIN projects p ON p.workdir = s.workdir;

  DROP TABLE sessions;
  ALTER TABLE sessions_v6 RENAME TO sessions;
  CREATE INDEX idx_sessions_project ON sessions (project_id, updated_at);
  `,
  // v7 — per-session selective MCP server and tool disclosure (Phase 2).
  `
  CREATE TABLE session_mcp_servers (
    session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    server_name   TEXT NOT NULL,
    enabled_tools TEXT,
    PRIMARY KEY (session_id, server_name)
  );
  `,
  // v8 — per-session explicit lazy skill activation (Phase 3).
  `
  CREATE TABLE session_skills (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    skill_id   TEXT NOT NULL,
    PRIMARY KEY (session_id, skill_id)
  );
  `,
  // v9 — structured task state and bounded artifact references (Phase 4).
  `
  CREATE TABLE session_task_state (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE session_artifacts (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_name   TEXT NOT NULL,
    content     TEXT NOT NULL,
    total_chars INTEGER NOT NULL,
    total_lines INTEGER NOT NULL,
    preview     TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE INDEX idx_artifacts_session ON session_artifacts (session_id, created_at);
  `,
  // v10 — parent-linked BTW side conversations isolated from main transcripts (Phase 5).
  `
  CREATE TABLE btw_threads (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    mode       TEXT NOT NULL CHECK (mode IN ('aside', 'tangent', 'ask')),
    title      TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX idx_btw_threads_session ON btw_threads (session_id, updated_at);

  CREATE TABLE btw_messages (
    id         TEXT PRIMARY KEY,
    thread_id  TEXT NOT NULL REFERENCES btw_threads(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT NOT NULL,
    usage      TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX idx_btw_messages_thread ON btw_messages (thread_id, created_at);
  `,
  // v11 — per-session operational metrics for daily-driver hardening (Phase 6).
  `
  CREATE TABLE session_metrics (
    session_id         TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    compactions        INTEGER NOT NULL DEFAULT 0,
    retries            INTEGER NOT NULL DEFAULT 0,
    permission_prompts INTEGER NOT NULL DEFAULT 0,
    permission_denials INTEGER NOT NULL DEFAULT 0,
    aborts             INTEGER NOT NULL DEFAULT 0,
    updated_at         TEXT NOT NULL
  );
  `,
];

export function openDatabase(path: string): Database.Database {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: Database.Database): void {
  // Table-rebuilding migrations require legacy foreign keys to be suspended
  // for the duration of the transaction. Enforcement is always restored.
  db.pragma("foreign_keys = OFF");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value: string }
      | undefined;
    const current = row ? Number(row.value) : 0;

    for (let version = current; version < MIGRATIONS.length; version++) {
      const apply = db.transaction(() => {
        db.exec(MIGRATIONS[version] as string);
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
          String(version + 1),
        );
      });
      apply();
    }
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
