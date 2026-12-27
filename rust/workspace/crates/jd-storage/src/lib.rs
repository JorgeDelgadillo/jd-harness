//! SQLite-backed persistence for jd-harness.
//! Direct Rust port of `packages/storage/src/index.ts` using bundled `rusqlite`.

#![forbid(unsafe_code)]

pub mod db;

use jd_contracts::{
    AgentBackend, ArtifactRef, BtwMessage, BtwMode, BtwThread, ContentBlock, Message,
    PermissionEffect, PermissionRule, Project, Role, Session, SessionMcpServer, SessionMetrics,
    SessionSearchHit, SessionUsage, TaskState, Usage, UsageBreakdown, UsageModelBreakdown,
};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::BTreeMap;

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, StorageError>;

#[derive(Debug, Clone, PartialEq)]
pub struct SessionSummary {
    pub through_message_id: String,
    pub summary: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct OpenCodeUsageState {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredArtifact {
    pub r#ref: ArtifactRef,
    pub content: String,
}

pub struct Storage {
    conn: Connection,
}

impl Storage {
    pub fn open(path: &str) -> Result<Self> {
        let conn = db::open_database(path)?;
        Ok(Self { conn })
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::open(":memory:")
    }

    // ---- Projects ----

    pub fn create_project(
        &self,
        id: &str,
        name: &str,
        workdir: &str,
        now: &str,
    ) -> Result<Project> {
        if let Some(existing) = self.get_project_by_workdir(workdir)? {
            return Ok(existing);
        }
        let display = if name.is_empty() { workdir } else { name };
        self.conn.execute(
            "INSERT INTO projects (id, name, workdir, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, display, workdir, now, now],
        )?;
        self.get_project(id)?
            .ok_or_else(|| StorageError::Invalid("failed to read back created project".into()))
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, name, workdir, created_at, updated_at FROM projects ORDER BY updated_at DESC, name ASC")?;
        let rows = stmt
            .query_map([], |row| {
                Ok(Project {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    workdir: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_project(&self, id: &str) -> Result<Option<Project>> {
        let row = self
            .conn
            .query_row(
                "SELECT id, name, workdir, created_at, updated_at FROM projects WHERE id = ?1",
                [id],
                |row| {
                    Ok(Project {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        workdir: row.get(2)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn get_project_by_workdir(&self, workdir: &str) -> Result<Option<Project>> {
        let row = self
            .conn
            .query_row(
                "SELECT id, name, workdir, created_at, updated_at FROM projects WHERE workdir = ?1",
                [workdir],
                |row| {
                    Ok(Project {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        workdir: row.get(2)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_project(&self, id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM projects WHERE id = ?1", [id])?;
        Ok(())
    }

    // ---- Sessions ----

    pub fn create_session(
        &mut self,
        id: &str,
        project_id: Option<&str>,
        workdir: Option<&str>,
        title: Option<&str>,
        backend: Option<AgentBackend>,
        now: &str,
    ) -> Result<Session> {
        let backend = backend.unwrap_or(AgentBackend::Native);
        let title_str = title.unwrap_or("");
        let project = match project_id {
            Some(pid) => self
                .get_project(pid)?
                .ok_or_else(|| StorageError::Invalid(format!("Unknown project: {pid}")))?,
            None => {
                let wd = workdir.ok_or_else(|| {
                    StorageError::Invalid("A projectId or workdir is required".into())
                })?;
                let pid = format!("project-{id}");
                self.create_project(&pid, wd, wd, now)?
            }
        };
        if let Some(wd) = workdir
            && project.workdir != wd
        {
            return Err(StorageError::Invalid(
                "Session workdir does not match the owning project".into(),
            ));
        }

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO sessions (id, title, project_id, backend, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, title_str, project.id, backend.as_str(), now, now],
        )?;
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
            params![now, project.id],
        )?;
        tx.commit()?;

        Ok(Session {
            id: id.to_owned(),
            project_id: project.id,
            title: title_str.to_owned(),
            workdir: project.workdir,
            backend,
            cli_model: None,
            created_at: now.to_owned(),
            updated_at: now.to_owned(),
        })
    }

    /// Copy a validated transcript prefix and the session-owned data it references.
    /// A failed copy must never leave an incomplete branch in the sidebar.
    pub fn branch(
        &self,
        source: &Session,
        id: &str,
        messages: &mut [Message],
        now: &str,
        new_id: impl Fn() -> String,
    ) -> Result<Session> {
        let tx = self.conn.unchecked_transaction()?;
        let title = format!(
            "{} (branch)",
            if source.title.is_empty() {
                "Session"
            } else {
                &source.title
            }
        );
        tx.execute("INSERT INTO sessions(id,title,project_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",params![id,title,source.project_id,now])?;
        tx.execute(
            "UPDATE projects SET updated_at=?1 WHERE id=?2",
            params![now, source.project_id],
        )?;
        tx.execute("INSERT INTO session_mcp_servers SELECT ?1,server_name,enabled_tools FROM session_mcp_servers WHERE session_id=?2", [id,&source.id])?;
        tx.execute(
            "INSERT INTO session_skills SELECT ?1,skill_id FROM session_skills WHERE session_id=?2",
            [id, &source.id],
        )?;
        tx.execute("INSERT INTO session_task_state SELECT ?1,state_json,?3 FROM session_task_state WHERE session_id=?2", [id,&source.id,now])?;
        let mut ids = Vec::new();
        for artifact in self.list_artifacts(&source.id)? {
            let copy = new_id();
            tx.execute("INSERT INTO session_artifacts SELECT ?1,?2,tool_name,content,total_chars,total_lines,preview,created_at FROM session_artifacts WHERE id=?3",params![copy,id,artifact.id])?;
            ids.push((
                format!("artifact id={}", artifact.id),
                format!("artifact id={copy}"),
            ));
        }
        for msg in messages {
            for block in &mut msg.content {
                if let ContentBlock::ToolResult { content, .. } = block {
                    for (old, new) in &ids {
                        *content = content.replace(old, new);
                    }
                }
            }
            tx.execute("INSERT INTO messages(id,session_id,role,content,usage,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                params![new_id(),id,msg.role.as_str(),serde_json::to_string(&msg.content)?,msg.usage.as_ref().map(serde_json::to_string).transpose()?,msg.created_at])?;
        }
        let branch = self
            .get_session(id)?
            .ok_or_else(|| StorageError::Invalid("Missing branch".into()))?;
        tx.commit()?;
        Ok(branch)
    }

    pub fn list_sessions(&self) -> Result<Vec<Session>> {
        let mut stmt = self.conn.prepare(
            "SELECT s.id, s.title, s.project_id, p.workdir, s.backend, s.created_at, s.updated_at, s.cli_model \
             FROM sessions s JOIN projects p ON p.id = s.project_id ORDER BY s.updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let backend_s: String = row.get(4)?;
                Ok(Session {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    project_id: row.get(2)?,
                    workdir: row.get(3)?,
                    backend: AgentBackend::from_db(&backend_s),
                    cli_model: row.get(7)?,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_session(&self, id: &str) -> Result<Option<Session>> {
        let row = self
            .conn
            .query_row(
                "SELECT s.id, s.title, s.project_id, p.workdir, s.backend, s.created_at, s.updated_at, s.cli_model \
                 FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?1",
                [id],
                |row| {
                    let backend_s: String = row.get(4)?;
                    Ok(Session {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        project_id: row.get(2)?,
                        workdir: row.get(3)?,
                        backend: AgentBackend::from_db(&backend_s),
                    cli_model: row.get(7)?,
                        created_at: row.get(5)?,
                        updated_at: row.get(6)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_session(&self, id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM sessions WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn set_session_title(&self, id: &str, title: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE sessions SET title = ?1 WHERE id = ?2",
            params![title, id],
        )?;
        Ok(())
    }

    pub fn set_session_backend(&self, id: &str, backend: AgentBackend) -> Result<()> {
        self.conn.execute(
            "UPDATE sessions SET backend = ?1, cli_session_id = NULL, cli_model = NULL WHERE id = ?2 AND backend != ?1",
            params![backend.as_str(), id],
        )?;
        Ok(())
    }

    pub fn cli_session_id(&self, id: &str) -> Result<Option<String>> {
        Ok(self.conn.query_row(
            "SELECT cli_session_id FROM sessions WHERE id=?1",
            [id],
            |row| row.get(0),
        )?)
    }

    pub fn set_cli_session_id(&self, id: &str, remote: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE sessions SET cli_session_id=?2 WHERE id=?1",
            [id, remote],
        )?;
        Ok(())
    }

    pub fn set_cli_model(&self, id: &str, model: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE sessions SET cli_model=?2 WHERE id=?1",
            params![id, model],
        )?;
        Ok(())
    }

    pub fn get_opencode_session_id(&self, id: &str) -> Result<Option<String>> {
        let row = self
            .conn
            .query_row(
                "SELECT opencode_session_id FROM sessions WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        Ok(row)
    }

    pub fn set_opencode_session_id(&self, id: &str, opencode_session_id: &str) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        let changed = tx.execute(
            "UPDATE sessions SET opencode_session_id = ?1 WHERE id = ?2 AND opencode_session_id IS NOT ?1",
            params![opencode_session_id, id],
        )?;
        if changed != 0 {
            tx.execute(
                "DELETE FROM opencode_usage_state WHERE session_id = ?1",
                [id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Store the cumulative counters and their billable delta atomically.
    pub fn record_opencode_usage(
        &self,
        id: &str,
        model: &str,
        current: OpenCodeUsageState,
        now: &str,
    ) -> Result<Option<OpenCodeUsageState>> {
        if current.input_tokens < 0
            || current.output_tokens < 0
            || !current.cost_usd.is_finite()
            || current.cost_usd < 0.0
        {
            return Err(StorageError::Invalid("Invalid OpenCode counters".into()));
        }
        let tx = self.conn.unchecked_transaction()?;
        let previous = self.get_opencode_usage_state(id)?.unwrap_or_default();
        // If any counter rolls back, OpenCode started a new sequence.
        let delta = if current.input_tokens < previous.input_tokens
            || current.output_tokens < previous.output_tokens
            || current.cost_usd < previous.cost_usd
        {
            current.clone()
        } else {
            OpenCodeUsageState {
                input_tokens: current.input_tokens - previous.input_tokens,
                output_tokens: current.output_tokens - previous.output_tokens,
                cost_usd: current.cost_usd - previous.cost_usd,
            }
        };
        self.set_opencode_usage_state(id, &current)?;
        let changed = delta != OpenCodeUsageState::default();
        if changed {
            self.append_usage(
                id,
                "opencode",
                model,
                delta.input_tokens,
                delta.output_tokens,
                Some(delta.cost_usd),
                Some(0.0),
                now,
            )?;
        }
        tx.commit()?;
        Ok(changed.then_some(delta))
    }

    pub fn get_opencode_usage_state(&self, id: &str) -> Result<Option<OpenCodeUsageState>> {
        let row = self
            .conn
            .query_row(
                "SELECT input_tokens, output_tokens, cost_usd FROM opencode_usage_state WHERE session_id = ?1",
                [id],
                |row| {
                    Ok(OpenCodeUsageState {
                        input_tokens: row.get(0)?,
                        output_tokens: row.get(1)?,
                        cost_usd: row.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn set_opencode_usage_state(&self, id: &str, state: &OpenCodeUsageState) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO opencode_usage_state (session_id, input_tokens, output_tokens, cost_usd) VALUES (?1, ?2, ?3, ?4)",
            params![id, state.input_tokens, state.output_tokens, state.cost_usd],
        )?;
        Ok(())
    }

    // ---- Messages ----

    pub fn append_message(&mut self, message: &Message) -> Result<()> {
        let content_json = serde_json::to_string(&message.content)?;
        let usage_json = message
            .usage
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO messages (id, session_id, role, content, usage, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                message.id,
                message.session_id,
                message.role.as_str(),
                content_json,
                usage_json,
                message.created_at
            ],
        )?;
        tx.execute(
            "UPDATE sessions SET updated_at = ?1 WHERE id = ?2",
            params![message.created_at, message.session_id],
        )?;
        tx.execute(
            "UPDATE projects SET updated_at = ?1 WHERE id = (SELECT project_id FROM sessions WHERE id = ?2)",
            params![message.created_at, message.session_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_messages(&self, session_id: &str) -> Result<Vec<Message>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, role, content, usage, created_at FROM messages WHERE session_id = ?1 ORDER BY created_at ASC, rowid ASC",
        )?;
        let raw_rows = stmt
            .query_map([session_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let mut out = Vec::with_capacity(raw_rows.len());
        for (id, sid, role_s, content_s, usage_s, created_at) in raw_rows {
            let role = if role_s == "user" {
                Role::User
            } else {
                Role::Assistant
            };
            let content: Vec<ContentBlock> = serde_json::from_str(&content_s)?;
            let usage: Option<Usage> = usage_s.as_deref().map(serde_json::from_str).transpose()?;
            out.push(Message {
                id,
                session_id: sid,
                role,
                content,
                created_at,
                usage,
            });
        }
        Ok(out)
    }

    // ---- Permission rules ----

    pub fn add_rule(&self, rule: &PermissionRule, now: &str) -> Result<()> {
        let created = if rule.created_at.is_empty() {
            now
        } else {
            &rule.created_at
        };
        self.conn.execute(
            "INSERT INTO permission_rules (scope, tool, pattern, effect, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![rule.scope, rule.tool, rule.pattern, rule.effect.as_str(), created],
        )?;
        Ok(())
    }

    pub fn list_rules(&self) -> Result<Vec<PermissionRule>> {
        let mut stmt = self.conn.prepare(
            "SELECT scope, tool, pattern, effect, created_at FROM permission_rules ORDER BY id ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let eff_s: String = row.get(3)?;
                Ok(PermissionRule {
                    scope: row.get(0)?,
                    tool: row.get(1)?,
                    pattern: row.get(2)?,
                    effect: PermissionEffect::from_db(&eff_s),
                    created_at: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    // ---- Summaries ----

    pub fn get_summary(&self, session_id: &str) -> Result<Option<SessionSummary>> {
        let row = self
            .conn
            .query_row(
                "SELECT through_message_id, summary, created_at FROM session_summaries WHERE session_id = ?1",
                [session_id],
                |row| {
                    Ok(SessionSummary {
                        through_message_id: row.get(0)?,
                        summary: row.get(1)?,
                        created_at: row.get(2)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn set_summary(
        &self,
        session_id: &str,
        through_message_id: &str,
        summary: &str,
        now: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO session_summaries (session_id, through_message_id, summary, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, through_message_id, summary, now],
        )?;
        Ok(())
    }

    // ---- Session MCP servers ----

    pub fn get_session_mcp_servers(&self, session_id: &str) -> Result<Vec<SessionMcpServer>> {
        let mut stmt = self.conn.prepare(
            "SELECT server_name, enabled_tools FROM session_mcp_servers WHERE session_id = ?1 ORDER BY server_name ASC",
        )?;
        let raw = stmt
            .query_map([session_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut out = Vec::with_capacity(raw.len());
        for (server, tools_json) in raw {
            let tools = tools_json
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?;
            out.push(SessionMcpServer { server, tools });
        }
        Ok(out)
    }

    pub fn set_session_mcp_server(
        &self,
        session_id: &str,
        server: &str,
        enabled: bool,
        tools: Option<&[String]>,
    ) -> Result<Vec<SessionMcpServer>> {
        if !enabled {
            self.conn.execute(
                "DELETE FROM session_mcp_servers WHERE session_id = ?1 AND server_name = ?2",
                params![session_id, server],
            )?;
        } else {
            let tools_json = tools.map(serde_json::to_string).transpose()?;
            self.conn.execute(
                "INSERT OR REPLACE INTO session_mcp_servers (session_id, server_name, enabled_tools) VALUES (?1, ?2, ?3)",
                params![session_id, server, tools_json],
            )?;
        }
        self.get_session_mcp_servers(session_id)
    }

    // ---- Session Skills ----

    pub fn get_session_skills(&self, session_id: &str) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT skill_id FROM session_skills WHERE session_id = ?1 ORDER BY skill_id ASC",
        )?;
        let rows = stmt
            .query_map([session_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn set_session_skill(
        &self,
        session_id: &str,
        skill_id: &str,
        active: bool,
    ) -> Result<Vec<String>> {
        if active {
            self.conn.execute(
                "INSERT OR IGNORE INTO session_skills (session_id, skill_id) VALUES (?1, ?2)",
                params![session_id, skill_id],
            )?;
        } else {
            self.conn.execute(
                "DELETE FROM session_skills WHERE session_id = ?1 AND skill_id = ?2",
                params![session_id, skill_id],
            )?;
        }
        self.get_session_skills(session_id)
    }

    // ---- Task State ----

    pub fn get_task_state(&self, session_id: &str) -> Result<Option<TaskState>> {
        let row = self
            .conn
            .query_row(
                "SELECT state_json, updated_at FROM session_task_state WHERE session_id = ?1",
                [session_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        match row {
            Some((json, updated_at)) => {
                let mut state: TaskState = serde_json::from_str(&json)?;
                state.updated_at = updated_at;
                Ok(Some(state))
            }
            None => Ok(None),
        }
    }

    pub fn set_task_state(&self, session_id: &str, state: &TaskState) -> Result<()> {
        let json = serde_json::to_string(state)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO session_task_state (session_id, state_json, updated_at) VALUES (?1, ?2, ?3)",
            params![session_id, json, state.updated_at],
        )?;
        Ok(())
    }

    // ---- Artifacts ----

    #[allow(clippy::too_many_arguments)]
    pub fn save_artifact(
        &self,
        id: &str,
        session_id: &str,
        tool_name: &str,
        content: &str,
        preview: &str,
        now: &str,
    ) -> Result<ArtifactRef> {
        let total_chars = content.encode_utf16().count();
        let total_lines = if content.is_empty() {
            0
        } else {
            content.split('\n').count()
        };
        self.conn.execute(
            "INSERT INTO session_artifacts (id, session_id, tool_name, content, total_chars, total_lines, preview, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, session_id, tool_name, content, total_chars as i64, total_lines as i64, preview, now],
        )?;
        Ok(ArtifactRef {
            id: id.to_owned(),
            session_id: session_id.to_owned(),
            tool_name: tool_name.to_owned(),
            total_chars,
            total_lines,
            preview: preview.to_owned(),
            created_at: now.to_owned(),
        })
    }

    pub fn list_artifacts(&self, session_id: &str) -> Result<Vec<ArtifactRef>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, tool_name, total_chars, total_lines, preview, created_at \
             FROM session_artifacts WHERE session_id = ?1 ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = stmt
            .query_map([session_id], |row| {
                Ok(ArtifactRef {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    tool_name: row.get(2)?,
                    total_chars: row.get::<_, i64>(3)? as usize,
                    total_lines: row.get::<_, i64>(4)? as usize,
                    preview: row.get(5)?,
                    created_at: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_artifact_content(
        &self,
        session_id: &str,
        artifact_id: &str,
    ) -> Result<Option<StoredArtifact>> {
        let row = self
            .conn
            .query_row(
                "SELECT id, session_id, tool_name, content, total_chars, total_lines, preview, created_at \
                 FROM session_artifacts WHERE session_id = ?1 AND id = ?2",
                params![session_id, artifact_id],
                |row| {
                    Ok(StoredArtifact {
                        r#ref: ArtifactRef {
                            id: row.get(0)?,
                            session_id: row.get(1)?,
                            tool_name: row.get(2)?,
                            total_chars: row.get::<_, i64>(4)? as usize,
                            total_lines: row.get::<_, i64>(5)? as usize,
                            preview: row.get(6)?,
                            created_at: row.get(7)?,
                        },
                        content: row.get(3)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    // ---- BTW Threads & Messages ----

    pub fn create_btw_thread(
        &self,
        id: &str,
        session_id: &str,
        mode: BtwMode,
        title: &str,
        now: &str,
    ) -> Result<BtwThread> {
        self.conn.execute(
            "INSERT INTO btw_threads (id, session_id, mode, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, session_id, mode.as_str(), title, now, now],
        )?;
        Ok(BtwThread {
            id: id.to_owned(),
            session_id: session_id.to_owned(),
            mode,
            title: title.to_owned(),
            created_at: now.to_owned(),
            updated_at: now.to_owned(),
        })
    }

    pub fn get_btw_thread(&self, thread_id: &str) -> Result<Option<BtwThread>> {
        let row = self
            .conn
            .query_row(
                "SELECT id, session_id, mode, title, created_at, updated_at FROM btw_threads WHERE id = ?1",
                [thread_id],
                |row| {
                    let mode_s: String = row.get(2)?;
                    Ok(BtwThread {
                        id: row.get(0)?,
                        session_id: row.get(1)?,
                        mode: BtwMode::from_db(&mode_s),
                        title: row.get(3)?,
                        created_at: row.get(4)?,
                        updated_at: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn list_btw_threads(&self, session_id: &str) -> Result<Vec<BtwThread>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, mode, title, created_at, updated_at \
             FROM btw_threads WHERE session_id = ?1 ORDER BY updated_at DESC, rowid DESC",
        )?;
        let rows = stmt
            .query_map([session_id], |row| {
                let mode_s: String = row.get(2)?;
                Ok(BtwThread {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    mode: BtwMode::from_db(&mode_s),
                    title: row.get(3)?,
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn delete_btw_thread(&self, thread_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM btw_threads WHERE id = ?1", [thread_id])?;
        Ok(())
    }

    pub fn append_btw_message(&mut self, message: &BtwMessage) -> Result<()> {
        let content_json = serde_json::to_string(&message.content)?;
        let usage_json = message
            .usage
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO btw_messages (id, thread_id, role, content, usage, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                message.id,
                message.thread_id,
                message.role.as_str(),
                content_json,
                usage_json,
                message.created_at
            ],
        )?;
        tx.execute(
            "UPDATE btw_threads SET updated_at = ?1 WHERE id = ?2",
            params![message.created_at, message.thread_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_btw_messages(&self, thread_id: &str) -> Result<Vec<BtwMessage>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, thread_id, role, content, usage, created_at FROM btw_messages WHERE thread_id = ?1 ORDER BY created_at ASC, rowid ASC",
        )?;
        let raw = stmt
            .query_map([thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut out = Vec::with_capacity(raw.len());
        for (id, tid, role_s, content_s, usage_s, created_at) in raw {
            out.push(BtwMessage {
                id,
                thread_id: tid,
                role: if role_s == "user" {
                    Role::User
                } else {
                    Role::Assistant
                },
                content: serde_json::from_str(&content_s)?,
                usage: usage_s.as_deref().map(serde_json::from_str).transpose()?,
                created_at,
            });
        }
        Ok(out)
    }

    pub fn clear_btw_messages(&mut self, thread_id: &str, now: &str) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM btw_messages WHERE thread_id = ?1", [thread_id])?;
        tx.execute(
            "UPDATE btw_threads SET updated_at = ?1 WHERE id = ?2",
            params![now, thread_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    // ---- Session Metrics & Usage ----

    pub fn increment_session_metric(
        &self,
        session_id: &str,
        column: &str,
        now: &str,
    ) -> Result<()> {
        let valid = matches!(
            column,
            "compactions" | "retries" | "permission_prompts" | "permission_denials" | "aborts"
        );
        if !valid {
            return Err(StorageError::Invalid(format!(
                "Invalid metric column: {column}"
            )));
        }
        let sql = format!(
            "INSERT INTO session_metrics (session_id, {column}, updated_at) VALUES (?1, 1, ?2) \
             ON CONFLICT(session_id) DO UPDATE SET {column} = {column} + 1, updated_at = ?2"
        );
        self.conn.execute(&sql, params![session_id, now])?;
        Ok(())
    }

    pub fn get_session_metrics(&self, session_id: &str) -> Result<SessionMetrics> {
        let usage = self.get_session_usage(session_id)?;
        let row = self
            .conn
            .query_row(
                "SELECT compactions, retries, permission_prompts, permission_denials, aborts, updated_at \
                 FROM session_metrics WHERE session_id = ?1",
                [session_id],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                },
            )
            .optional()?;
        let (compactions, retries, prompts, denials, aborts, updated_at) =
            row.unwrap_or((0, 0, 0, 0, 0, None));
        Ok(SessionMetrics {
            session_id: session_id.to_owned(),
            turns: usage.turns,
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            compactions,
            retries,
            permission_prompts: prompts,
            permission_denials: denials,
            aborts,
            manual_interventions: prompts + aborts,
            updated_at,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn append_usage(
        &self,
        session_id: &str,
        provider: &str,
        model: &str,
        input_tokens: i64,
        output_tokens: i64,
        input_cost_usd: Option<f64>,
        output_cost_usd: Option<f64>,
        now: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO usage_log (session_id, provider, model, input_tokens, output_tokens, input_cost_usd, output_cost_usd, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                session_id,
                provider,
                model,
                input_tokens,
                output_tokens,
                input_cost_usd,
                output_cost_usd,
                now
            ],
        )?;
        Ok(())
    }

    pub fn get_session_usage(&self, session_id: &str) -> Result<SessionUsage> {
        let (input_tokens, output_tokens, turns) = self.conn.query_row(
            "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0), COUNT(*) \
             FROM usage_log WHERE session_id = ?1",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        Ok(SessionUsage {
            input_tokens,
            output_tokens,
            turns,
        })
    }

    pub fn get_usage_breakdown(&self, session_id: Option<&str>) -> Result<Vec<UsageBreakdown>> {
        let mut by_session: BTreeMap<String, UsageBreakdown> = BTreeMap::new();
        let sql = if session_id.is_some() {
            "SELECT u.session_id, COALESCE(s.title, ''), u.provider, u.model, COUNT(*), \
             COALESCE(SUM(u.input_tokens), 0), COALESCE(SUM(u.output_tokens), 0), \
             COALESCE(SUM(u.input_cost_usd), 0.0), COALESCE(SUM(u.output_cost_usd), 0.0), \
             SUM(CASE WHEN u.input_cost_usd IS NULL OR u.output_cost_usd IS NULL THEN 1 ELSE 0 END) \
             FROM usage_log u LEFT JOIN sessions s ON s.id = u.session_id \
             WHERE u.session_id = ?1 GROUP BY u.session_id, u.provider, u.model"
        } else {
            "SELECT u.session_id, COALESCE(s.title, ''), u.provider, u.model, COUNT(*), \
             COALESCE(SUM(u.input_tokens), 0), COALESCE(SUM(u.output_tokens), 0), \
             COALESCE(SUM(u.input_cost_usd), 0.0), COALESCE(SUM(u.output_cost_usd), 0.0), \
             SUM(CASE WHEN u.input_cost_usd IS NULL OR u.output_cost_usd IS NULL THEN 1 ELSE 0 END) \
             FROM usage_log u LEFT JOIN sessions s ON s.id = u.session_id \
             GROUP BY u.session_id, u.provider, u.model"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let mut rows = if let Some(sid) = session_id {
            stmt.query([sid])?
        } else {
            stmt.query([])?
        };
        while let Some(row) = rows.next()? {
            let sid: String = row.get::<_, Option<String>>(0)?.unwrap_or_default();
            let title: String = row.get(1)?;
            let provider: String = row.get(2)?;
            let model: String = row.get(3)?;
            let turns: i64 = row.get(4)?;
            let input_tokens: i64 = row.get(5)?;
            let output_tokens: i64 = row.get(6)?;
            let cost_usd: f64 = row.get::<_, f64>(7)? + row.get::<_, f64>(8)?;
            let unpriced_turns: i64 = row.get(9)?;

            let entry = by_session
                .entry(sid.clone())
                .or_insert_with(|| UsageBreakdown {
                    session_id: sid,
                    title,
                    turns: 0,
                    input_tokens: 0,
                    output_tokens: 0,
                    cost_usd: 0.0,
                    unpriced_turns: 0,
                    by_model: Vec::new(),
                });
            entry.turns += turns;
            entry.input_tokens += input_tokens;
            entry.output_tokens += output_tokens;
            entry.cost_usd += cost_usd;
            entry.unpriced_turns += unpriced_turns;
            entry.by_model.push(UsageModelBreakdown {
                provider,
                model,
                turns,
                input_tokens,
                output_tokens,
                cost_usd,
                unpriced_turns,
            });
        }
        Ok(by_session.into_values().collect())
    }

    pub fn search_messages(&self, query: &str, limit: usize) -> Result<Vec<SessionSearchHit>> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let escaped = q.replace('!', "!!").replace('%', "!%").replace('_', "!_");
        let like = format!("%{escaped}%");
        let mut stmt = self.conn.prepare(
            "SELECT m.session_id, s.title, m.id, m.role, m.content, m.created_at \
             FROM messages m JOIN sessions s ON s.id = m.session_id \
             WHERE m.content LIKE ?1 ESCAPE '!' COLLATE NOCASE ORDER BY m.created_at DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![like, limit as i64], |row| {
                let role_s: String = row.get(3)?;
                let content_s: String = row.get(4)?;
                let blocks: Vec<ContentBlock> = serde_json::from_str(&content_s).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                let snippet = search_snippet(blocks, q);
                Ok(SessionSearchHit {
                    session_id: row.get(0)?,
                    session_title: row.get(1)?,
                    message_id: row.get(2)?,
                    role: if role_s == "user" {
                        Role::User
                    } else {
                        Role::Assistant
                    },
                    snippet,
                    created_at: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

fn search_snippet(blocks: Vec<ContentBlock>, query: &str) -> String {
    let text = blocks
        .into_iter()
        .map(|block| match block {
            ContentBlock::Text { text } => text,
            ContentBlock::ToolCall { name, input, .. } => format!("{name} {input}"),
            ContentBlock::ToolResult { content, .. } => content,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let lower = text.to_lowercase();
    let Some(offset) = lower.find(&query.to_lowercase()) else {
        return text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(180)
            .collect();
    };
    let index = lower[..offset].encode_utf16().count();
    let units: Vec<u16> = text.encode_utf16().collect();
    let start = index.saturating_sub(90).min(units.len());
    let end = (index + query.encode_utf16().count() + 90).min(units.len());
    let snippet = String::from_utf16_lossy(&units[start..end])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "{}{snippet}{}",
        if start > 0 { "…" } else { "" },
        if end < units.len() { "…" } else { "" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_counters_survive_reopen_and_reset_without_double_counting() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut db = Storage::open(path.to_str().unwrap()).unwrap();
        db.create_session(
            "s",
            None,
            Some("/tmp"),
            None,
            Some(AgentBackend::Opencode),
            "t",
        )
        .unwrap();
        db.set_opencode_session_id("s", "oc_1").unwrap();
        let counters = |input_tokens, output_tokens, cost_usd| OpenCodeUsageState {
            input_tokens,
            output_tokens,
            cost_usd,
        };
        let record = |db: &Storage, current| {
            db.record_opencode_usage("s", "model", current, "t")
                .unwrap()
        };
        record(&db, counters(100, 20, 0.25));
        drop(db);
        let db = Storage::open(path.to_str().unwrap()).unwrap();
        db.set_opencode_session_id("s", "oc_1").unwrap();
        assert_eq!(record(&db, counters(100, 20, 0.25)), None);
        assert_eq!(
            record(&db, counters(150, 25, 0.5)),
            Some(counters(50, 5, 0.25))
        );
        assert_eq!(record(&db, counters(0, 0, 0.0)), None);
        record(&db, counters(12, 2, 0.125));
        db.set_opencode_session_id("s", "oc_2").unwrap();
        record(&db, counters(18, 3, 0.25));
        let totals = &db.get_usage_breakdown(Some("s")).unwrap()[0];
        assert_eq!(
            (totals.input_tokens, totals.output_tokens, totals.turns),
            (180, 30, 4)
        );
        assert_eq!(totals.cost_usd, 0.875);
        db.conn.execute("DROP TABLE usage_log", []).unwrap();
        assert!(
            db.record_opencode_usage("s", "model", counters(99, 12, 1.0), "t")
                .is_err()
        );
        assert_eq!(
            db.get_opencode_usage_state("s").unwrap(),
            Some(counters(18, 3, 0.25))
        );
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn cli_sessions_keep_their_model_and_remote_id_until_backend_changes() {
        let mut db = Storage::open_in_memory().unwrap();
        let now = "2026-12-07T00:00:00Z";
        db.create_project("p", "Demo", "/tmp/demo", now).unwrap();
        db.create_session("s", Some("p"), None, None, Some(AgentBackend::Codex), now)
            .unwrap();
        db.set_cli_model("s", Some("example")).unwrap();
        db.set_cli_session_id("s", "remote").unwrap();
        db.set_session_backend("s", AgentBackend::Codex).unwrap();
        assert_eq!(db.cli_session_id("s").unwrap().as_deref(), Some("remote"));
        assert_eq!(
            db.list_sessions().unwrap()[0].cli_model.as_deref(),
            Some("example")
        );
        db.set_session_backend("s", AgentBackend::Claude).unwrap();
        let session = db.get_session("s").unwrap().unwrap();
        assert_eq!(session.backend, AgentBackend::Claude);
        assert_eq!(session.cli_model, None);
        assert_eq!(db.cli_session_id("s").unwrap(), None);
    }

    #[test]
    fn runs_all_12_migrations_and_roundtrips_domain_data() {
        let mut storage = Storage::open_in_memory().unwrap();
        let proj = storage
            .create_project("p1", "Demo", "/tmp/demo", "2026-12-07T00:00:00Z")
            .unwrap();
        assert_eq!(proj.workdir, "/tmp/demo");

        let sess = storage
            .create_session(
                "s1",
                Some("p1"),
                None,
                Some("Hello"),
                None,
                "2026-12-07T00:00:01Z",
            )
            .unwrap();
        assert_eq!(sess.project_id, "p1");
        assert_eq!(sess.workdir, "/tmp/demo");

        let msg = Message {
            id: "m1".into(),
            session_id: "s1".into(),
            role: Role::User,
            content: vec![ContentBlock::Text {
                text: "migrate to rust".into(),
            }],
            created_at: "2026-12-07T00:00:02Z".into(),
            usage: Some(Usage {
                input_tokens: 10,
                output_tokens: 20,
            }),
        };
        storage.append_message(&msg).unwrap();
        assert_eq!(storage.list_messages("s1").unwrap().len(), 1);

        storage
            .append_usage(
                "s1",
                "anthropic",
                "claude-sonnet-5-5",
                10,
                20,
                Some(0.01),
                Some(0.02),
                "2026-12-07T00:00:02Z",
            )
            .unwrap();
        let metrics = storage.get_session_metrics("s1").unwrap();
        assert_eq!(metrics.turns, 1);
        assert_eq!(metrics.input_tokens, 10);

        let art = storage
            .save_artifact(
                "a1",
                "s1",
                "bash",
                "line1\nline2",
                "line1",
                "2026-12-07T00:00:03Z",
            )
            .unwrap();
        assert_eq!(art.total_lines, 2);
        assert!(storage.get_artifact_content("s1", "a1").unwrap().is_some());

        let btw = storage
            .create_btw_thread("b1", "s1", BtwMode::Ask, "Side Q", "2026-12-07T00:00:04Z")
            .unwrap();
        assert_eq!(btw.mode, BtwMode::Ask);
        assert_eq!(storage.search_messages("rust", 10).unwrap().len(), 1);
    }
}
