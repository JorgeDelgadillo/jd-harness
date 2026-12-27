//! SQLite database initialization and versioned schema migrations (v1..v12).
//! Direct port of `packages/storage/src/db.ts` using bundled `rusqlite`.

#![forbid(unsafe_code)]

use rusqlite::Connection;

/// Versions 1 through 11 match the TypeScript reference database.
pub const MIGRATIONS: &[&str] = &[
    // v1 — Phase 1 walking skeleton.
    r#"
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
    "#,
    // v2 — priced usage log (Phase 2 cost breakdown).
    r#"
    ALTER TABLE usage_log ADD COLUMN input_cost_usd REAL;
    ALTER TABLE usage_log ADD COLUMN output_cost_usd REAL;
    CREATE INDEX idx_usage_session ON usage_log (session_id);
    "#,
    // v3 — rolling context summaries (Phase 2 compaction).
    r#"
    CREATE TABLE session_summaries (
      session_id         TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      through_message_id TEXT NOT NULL,
      summary            TEXT NOT NULL,
      created_at         TEXT NOT NULL
    );
    "#,
    // v4 — external agent backends (OpenCode first).
    r#"
    ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'native';
    ALTER TABLE sessions ADD COLUMN opencode_session_id TEXT;
    "#,
    // v5 — last cumulative OpenCode usage per session (for delta accounting).
    r#"
    CREATE TABLE opencode_usage_state (
      session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      input_tokens  INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cost_usd      REAL NOT NULL
    );
    "#,
    // v6 — explicit Project ownership; Session.workdir becomes derived.
    r#"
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
    "#,
    // v7 — per-session selective MCP server and tool disclosure.
    r#"
    CREATE TABLE session_mcp_servers (
      session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      server_name   TEXT NOT NULL,
      enabled_tools TEXT,
      PRIMARY KEY (session_id, server_name)
    );
    "#,
    // v8 — per-session explicit lazy skill activation.
    r#"
    CREATE TABLE session_skills (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      skill_id   TEXT NOT NULL,
      PRIMARY KEY (session_id, skill_id)
    );
    "#,
    // v9 — structured task state and bounded artifact references.
    r#"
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
    "#,
    // v10 — parent-linked BTW side conversations isolated from main transcripts.
    r#"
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
    "#,
    // v11 — per-session operational metrics.
    r#"
    CREATE TABLE session_metrics (
      session_id         TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      compactions        INTEGER NOT NULL DEFAULT 0,
      retries            INTEGER NOT NULL DEFAULT 0,
      permission_prompts INTEGER NOT NULL DEFAULT 0,
      permission_denials INTEGER NOT NULL DEFAULT 0,
      aborts             INTEGER NOT NULL DEFAULT 0,
      updated_at         TEXT NOT NULL
    );
    "#,
    // v12 — CLI-managed threads. Existing sessions keep their backend and history.
    r#"
    ALTER TABLE sessions ADD COLUMN cli_session_id TEXT;
    ALTER TABLE sessions ADD COLUMN cli_model TEXT;
    "#,
];

pub fn open_database(path: &str) -> rusqlite::Result<Connection> {
    let mut conn = if path == ":memory:" {
        Connection::open_in_memory()?
    } else {
        Connection::open(path)?
    };
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    migrate(&mut conn)?;
    Ok(conn)
}

fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let res = (|| -> rusqlite::Result<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )?;
        let current: usize = match conn.query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |row| row.get::<_, String>(0),
        ) {
            Ok(v) => v.parse::<usize>().unwrap_or(0),
            Err(rusqlite::Error::QueryReturnedNoRows) => 0,
            Err(e) => return Err(e),
        };

        for (version, sql) in MIGRATIONS.iter().enumerate().skip(current) {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                [&(version + 1).to_string()],
            )?;
            tx.commit()?;
        }
        Ok(())
    })();
    let _ = conn.pragma_update(None, "foreign_keys", "ON");
    res
}

/// Snapshot committed pages, including WAL frames, without migrating the source.
pub fn snapshot_legacy(source: &std::path::Path, target: &std::path::Path) -> rusqlite::Result<()> {
    let conn = Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let version: String = conn.query_row(
        "SELECT value FROM meta WHERE key='schema_version'",
        [],
        |row| row.get(0),
    )?;
    if !matches!(version.parse::<usize>(), Ok(v) if v > 0 && v <= MIGRATIONS.len()) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    conn.execute(
        "VACUUM INTO ?1",
        [target
            .to_str()
            .ok_or_else(|| rusqlite::Error::InvalidPath(target.into()))?],
    )?;
    let copy = Connection::open(target)?;
    let check: String = copy.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
    if check != "ok" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}
