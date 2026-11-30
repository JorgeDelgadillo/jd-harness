import type {
  AgentBackend,
  ArtifactRef,
  BtwMessage,
  BtwMode,
  BtwThread,
  ContentBlock,
  Message,
  PermissionRule,
  Project,
  Session,
  SessionMcpServer,
  SessionMetrics,
  SessionUsage,
  TaskState,
  Usage,
  UsageBreakdown,
  UsageModelBreakdown,
} from "@jd/contracts";
import Database from "better-sqlite3";
import { openDatabase } from "./db";

interface ProjectRow {
  id: string;
  name: string;
  workdir: string;
  created_at: string;
  updated_at: string;
}

interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  workdir: string;
  backend: string;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  usage: string | null;
  created_at: string;
}

interface RuleRow {
  id: number;
  scope: string;
  tool: string;
  pattern: string | null;
  effect: string;
  created_at: string;
}

/**
 * SQLite-backed persistence. Storage is dumb: it stores and returns
 * exactly what it is given. All domain logic lives in the core engine.
 */
export class Storage {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = openDatabase(path);
  }

  close(): void {
    this.db.close();
  }

  // ---- Projects ----

  createProject(input: { id: string; name: string; workdir: string; now: string }): Project {
    const existing = this.getProjectByWorkdir(input.workdir);
    if (existing) return existing;
    this.db
      .prepare(
        "INSERT INTO projects (id, name, workdir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.id, input.name || input.workdir, input.workdir, input.now, input.now);
    return this.getProject(input.id) as Project;
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC, name ASC")
      .all() as ProjectRow[];
    return rows.map(toProject);
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | ProjectRow
      | undefined;
    return row ? toProject(row) : null;
  }

  getProjectByWorkdir(workdir: string): Project | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE workdir = ?").get(workdir) as
      | ProjectRow
      | undefined;
    return row ? toProject(row) : null;
  }

  deleteProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  // ---- Sessions ----

  createSession(input: {
    id: string;
    projectId?: string;
    workdir?: string;
    title?: string;
    backend?: AgentBackend;
    now: string;
  }): Session {
    const now = input.now;
    const backend = input.backend ?? "native";
    const tx = this.db.transaction(() => {
      let project = input.projectId ? this.getProject(input.projectId) : null;
      if (input.projectId && !project) throw new Error(`Unknown project: ${input.projectId}`);
      if (!project) {
        if (!input.workdir) throw new Error("A projectId or workdir is required");
        project = this.createProject({
          id: `project-${input.id}`,
          name: input.workdir,
          workdir: input.workdir,
          now,
        });
      }
      if (input.workdir && project.workdir !== input.workdir) {
        throw new Error("Session workdir does not match the owning project");
      }
      this.db
        .prepare(
          "INSERT INTO sessions (id, title, project_id, backend, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(input.id, input.title ?? "", project.id, backend, now, now);
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, project.id);
      return project;
    });
    const project = tx();
    return {
      id: input.id,
      projectId: project.id,
      title: input.title ?? "",
      workdir: project.workdir,
      backend,
      createdAt: now,
      updatedAt: now,
    };
  }

  listSessions(): Session[] {
    const rows = this.db
      .prepare(
        "SELECT s.id, s.title, s.project_id, p.workdir, s.backend, s.created_at, s.updated_at FROM sessions s JOIN projects p ON p.id = s.project_id ORDER BY s.updated_at DESC",
      )
      .all() as SessionRow[];
    return rows.map(toSession);
  }

  getSession(id: string): Session | null {
    const row = this.db
      .prepare(
        "SELECT s.id, s.title, s.project_id, p.workdir, s.backend, s.created_at, s.updated_at FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?",
      )
      .get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  setSessionTitle(id: string, title: string): void {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  setSessionBackend(id: string, backend: AgentBackend): void {
    this.db.prepare("UPDATE sessions SET backend = ? WHERE id = ?").run(backend, id);
  }

  getOpenCodeSessionId(id: string): string | null {
    const row = this.db.prepare("SELECT opencode_session_id FROM sessions WHERE id = ?").get(id) as
      | { opencode_session_id: string | null }
      | undefined;
    return row?.opencode_session_id ?? null;
  }

  setOpenCodeSessionId(id: string, opencodeSessionId: string): void {
    this.db
      .prepare("UPDATE sessions SET opencode_session_id = ? WHERE id = ?")
      .run(opencodeSessionId, id);
  }

  getOpenCodeUsageState(
    id: string,
  ): { inputTokens: number; outputTokens: number; costUsd: number } | null {
    const row = this.db
      .prepare(
        "SELECT input_tokens, output_tokens, cost_usd FROM opencode_usage_state WHERE session_id = ?",
      )
      .get(id) as { input_tokens: number; output_tokens: number; cost_usd: number } | undefined;
    return row
      ? {
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          costUsd: row.cost_usd,
        }
      : null;
  }

  setOpenCodeUsageState(
    id: string,
    state: { inputTokens: number; outputTokens: number; costUsd: number },
  ): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO opencode_usage_state (session_id, input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?)",
      )
      .run(id, state.inputTokens, state.outputTokens, state.costUsd);
  }

  private touch(id: string, now: string): void {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, id);
    this.db
      .prepare(
        "UPDATE projects SET updated_at = ? WHERE id = (SELECT project_id FROM sessions WHERE id = ?)",
      )
      .run(now, id);
  }

  // ---- Messages ----

  appendMessage(message: Message): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, usage, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          message.id,
          message.sessionId,
          message.role,
          JSON.stringify(message.content),
          message.usage ? JSON.stringify(message.usage) : null,
          message.createdAt,
        );
      this.touch(message.sessionId, message.createdAt);
    });
    tx();
  }

  listMessages(sessionId: string): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sessionId) as MessageRow[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role as Message["role"],
      content: JSON.parse(row.content) as ContentBlock[],
      createdAt: row.created_at,
      usage: row.usage ? (JSON.parse(row.usage) as Usage) : null,
    }));
  }

  // ---- Permission rules ----

  addRule(rule: PermissionRule, now: string): void {
    this.db
      .prepare(
        "INSERT INTO permission_rules (scope, tool, pattern, effect, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(rule.scope, rule.tool, rule.pattern, rule.effect, now);
  }

  listRules(): PermissionRule[] {
    const rows = this.db
      .prepare("SELECT * FROM permission_rules ORDER BY id ASC")
      .all() as RuleRow[];
    return rows.map((row) => ({
      tool: row.tool,
      pattern: row.pattern,
      effect: row.effect as PermissionRule["effect"],
      scope: row.scope as PermissionRule["scope"],
      createdAt: row.created_at,
    }));
  }

  // ---- Context summaries ----

  getSummary(sessionId: string): {
    throughMessageId: string;
    summary: string;
    createdAt: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT through_message_id, summary, created_at FROM session_summaries WHERE session_id = ?",
      )
      .get(sessionId) as
      | { through_message_id: string; summary: string; created_at: string }
      | undefined;
    return row
      ? {
          throughMessageId: row.through_message_id,
          summary: row.summary,
          createdAt: row.created_at,
        }
      : null;
  }

  setSummary(sessionId: string, throughMessageId: string, summary: string, now: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO session_summaries (session_id, through_message_id, summary, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(sessionId, throughMessageId, summary, now);
  }

  // ---- Per-session MCP enablement ----

  getSessionMcpServers(sessionId: string): SessionMcpServer[] {
    const rows = this.db
      .prepare(
        "SELECT server_name, enabled_tools FROM session_mcp_servers WHERE session_id = ? ORDER BY server_name ASC",
      )
      .all(sessionId) as Array<{ server_name: string; enabled_tools: string | null }>;
    return rows.map((row) => ({
      server: row.server_name,
      tools: row.enabled_tools ? (JSON.parse(row.enabled_tools) as string[]) : null,
    }));
  }

  setSessionMcpServer(
    sessionId: string,
    server: string,
    enabled: boolean,
    tools?: string[] | null,
  ): SessionMcpServer[] {
    if (!enabled) {
      this.db
        .prepare("DELETE FROM session_mcp_servers WHERE session_id = ? AND server_name = ?")
        .run(sessionId, server);
    } else {
      const normalized =
        tools === undefined || tools === null
          ? null
          : JSON.stringify([...new Set(tools.map((tool) => tool.trim()).filter(Boolean))]);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO session_mcp_servers (session_id, server_name, enabled_tools) VALUES (?, ?, ?)",
        )
        .run(sessionId, server, normalized);
    }
    return this.getSessionMcpServers(sessionId);
  }

  // ---- Per-session active skills ----

  getSessionSkills(sessionId: string): string[] {
    const rows = this.db
      .prepare("SELECT skill_id FROM session_skills WHERE session_id = ? ORDER BY skill_id ASC")
      .all(sessionId) as Array<{ skill_id: string }>;
    return rows.map((row) => row.skill_id);
  }

  setSessionSkill(sessionId: string, skillId: string, active: boolean): string[] {
    if (!active) {
      this.db
        .prepare("DELETE FROM session_skills WHERE session_id = ? AND skill_id = ?")
        .run(sessionId, skillId);
    } else {
      this.db
        .prepare("INSERT OR IGNORE INTO session_skills (session_id, skill_id) VALUES (?, ?)")
        .run(sessionId, skillId);
    }
    return this.getSessionSkills(sessionId);
  }

  // ---- Structured task state ----

  getTaskState(sessionId: string): TaskState | null {
    const row = this.db
      .prepare("SELECT state_json, updated_at FROM session_task_state WHERE session_id = ?")
      .get(sessionId) as { state_json: string; updated_at: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.state_json) as Omit<TaskState, "updatedAt">;
    return { ...parsed, updatedAt: row.updated_at };
  }

  setTaskState(sessionId: string, state: TaskState): void {
    const { updatedAt, ...rest } = state;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO session_task_state (session_id, state_json, updated_at) VALUES (?, ?, ?)",
      )
      .run(sessionId, JSON.stringify(rest), updatedAt);
  }

  // ---- Artifacts ----

  saveArtifact(input: {
    id: string;
    sessionId: string;
    toolName: string;
    content: string;
    preview: string;
    createdAt: string;
  }): ArtifactRef {
    const totalChars = input.content.length;
    const totalLines = input.content.length === 0 ? 0 : input.content.split("\n").length;
    this.db
      .prepare(
        `INSERT INTO session_artifacts
           (id, session_id, tool_name, content, total_chars, total_lines, preview, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.toolName,
        input.content,
        totalChars,
        totalLines,
        input.preview,
        input.createdAt,
      );
    return {
      id: input.id,
      sessionId: input.sessionId,
      toolName: input.toolName,
      totalChars,
      totalLines,
      preview: input.preview,
      createdAt: input.createdAt,
    };
  }

  hasArtifacts(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM session_artifacts WHERE session_id = ? LIMIT 1")
      .get(sessionId);
    return row !== undefined;
  }

  listArtifacts(sessionId: string): ArtifactRef[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, tool_name, total_chars, total_lines, preview, created_at
         FROM session_artifacts
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId) as Array<{
      id: string;
      session_id: string;
      tool_name: string;
      total_chars: number;
      total_lines: number;
      preview: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      toolName: row.tool_name,
      totalChars: row.total_chars,
      totalLines: row.total_lines,
      preview: row.preview,
      createdAt: row.created_at,
    }));
  }

  getArtifactContent(
    sessionId: string,
    artifactId: string,
  ): { ref: ArtifactRef; content: string } | null {
    const row = this.db
      .prepare(
        `SELECT id, session_id, tool_name, content, total_chars, total_lines, preview, created_at
         FROM session_artifacts
         WHERE session_id = ? AND id = ?`,
      )
      .get(sessionId, artifactId) as
      | {
          id: string;
          session_id: string;
          tool_name: string;
          content: string;
          total_chars: number;
          total_lines: number;
          preview: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      ref: {
        id: row.id,
        sessionId: row.session_id,
        toolName: row.tool_name,
        totalChars: row.total_chars,
        totalLines: row.total_lines,
        preview: row.preview,
        createdAt: row.created_at,
      },
      content: row.content,
    };
  }

  // ---- BTW side conversations (Phase 5) ----

  createBtwThread(input: {
    id: string;
    sessionId: string;
    mode: BtwMode;
    title?: string;
    now: string;
  }): BtwThread {
    const title = input.title ?? "";
    this.db
      .prepare(
        `INSERT INTO btw_threads (id, session_id, mode, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.sessionId, input.mode, title, input.now, input.now);
    return {
      id: input.id,
      sessionId: input.sessionId,
      mode: input.mode,
      title,
      createdAt: input.now,
      updatedAt: input.now,
    };
  }

  getBtwThread(threadId: string): BtwThread | null {
    const row = this.db
      .prepare(
        `SELECT id, session_id, mode, title, created_at, updated_at
         FROM btw_threads
         WHERE id = ?`,
      )
      .get(threadId) as
      | {
          id: string;
          session_id: string;
          mode: BtwMode;
          title: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          sessionId: row.session_id,
          mode: row.mode,
          title: row.title,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }
      : null;
  }

  listBtwThreads(sessionId: string): BtwThread[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, mode, title, created_at, updated_at
         FROM btw_threads
         WHERE session_id = ?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(sessionId) as Array<{
      id: string;
      session_id: string;
      mode: BtwMode;
      title: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      mode: row.mode,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  setBtwThreadTitle(threadId: string, title: string, now: string): void {
    this.db
      .prepare("UPDATE btw_threads SET title = ?, updated_at = ? WHERE id = ?")
      .run(title, now, threadId);
  }

  deleteBtwThread(threadId: string): void {
    this.db.prepare("DELETE FROM btw_threads WHERE id = ?").run(threadId);
  }

  appendBtwMessage(message: BtwMessage): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO btw_messages (id, thread_id, role, content, usage, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          message.id,
          message.threadId,
          message.role,
          JSON.stringify(message.content),
          message.usage ? JSON.stringify(message.usage) : null,
          message.createdAt,
        );
      this.db
        .prepare("UPDATE btw_threads SET updated_at = ? WHERE id = ?")
        .run(message.createdAt, message.threadId);
    });
    tx();
  }

  listBtwMessages(threadId: string): BtwMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, role, content, usage, created_at
         FROM btw_messages
         WHERE thread_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(threadId) as Array<{
      id: string;
      thread_id: string;
      role: "user" | "assistant";
      content: string;
      usage: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      threadId: row.thread_id,
      role: row.role,
      content: JSON.parse(row.content) as ContentBlock[],
      usage: row.usage ? (JSON.parse(row.usage) as Usage) : null,
      createdAt: row.created_at,
    }));
  }

  clearBtwMessages(threadId: string, now: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM btw_messages WHERE thread_id = ?").run(threadId);
      this.db.prepare("UPDATE btw_threads SET updated_at = ? WHERE id = ?").run(now, threadId);
    });
    tx();
  }

  // ---- Operational session metrics (Phase 6) ----

  incrementSessionMetric(
    sessionId: string,
    field: "compactions" | "retries" | "permission_prompts" | "permission_denials" | "aborts",
    now: string,
  ): void {
    const column = (() => {
      switch (field) {
        case "compactions":
          return "compactions";
        case "retries":
          return "retries";
        case "permission_prompts":
          return "permission_prompts";
        case "permission_denials":
          return "permission_denials";
        case "aborts":
          return "aborts";
      }
    })();
    this.db
      .prepare(
        `INSERT INTO session_metrics (session_id, ${column}, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           ${column} = ${column} + 1,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, now);
  }

  getSessionMetrics(sessionId: string): SessionMetrics {
    const usage = this.getSessionUsage(sessionId);
    const row = this.db
      .prepare(
        `SELECT compactions, retries, permission_prompts, permission_denials, aborts, updated_at
         FROM session_metrics
         WHERE session_id = ?`,
      )
      .get(sessionId) as
      | {
          compactions: number;
          retries: number;
          permission_prompts: number;
          permission_denials: number;
          aborts: number;
          updated_at: string;
        }
      | undefined;

    const compactions = row?.compactions ?? 0;
    const retries = row?.retries ?? 0;
    const permissionPrompts = row?.permission_prompts ?? 0;
    const permissionDenials = row?.permission_denials ?? 0;
    const aborts = row?.aborts ?? 0;

    return {
      sessionId,
      turns: usage.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      compactions,
      retries,
      permissionPrompts,
      permissionDenials,
      aborts,
      manualInterventions: permissionPrompts + aborts,
      updatedAt: row?.updated_at ?? null,
    };
  }

  // ---- Usage ----

  appendUsage(
    input: {
      sessionId: string;
      provider: string;
      model: string;
      usage: Usage;
      inputCostUsd?: number | null;
      outputCostUsd?: number | null;
    },
    now: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO usage_log (session_id, provider, model, input_tokens, output_tokens, input_cost_usd, output_cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.sessionId,
        input.provider,
        input.model,
        input.usage.inputTokens,
        input.usage.outputTokens,
        input.inputCostUsd ?? null,
        input.outputCostUsd ?? null,
        now,
      );
  }

  getSessionUsage(sessionId: string): SessionUsage {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens, COUNT(*) AS turns FROM usage_log WHERE session_id = ?",
      )
      .get(sessionId) as { input_tokens: number; output_tokens: number; turns: number };
    return {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      turns: row.turns,
    };
  }

  /** Per-session, per-model cost breakdown (all sessions or one). */
  getUsageBreakdown(sessionId?: string): UsageBreakdown[] {
    const rows = this.db
      .prepare(
        `SELECT
           u.session_id AS session_id,
           s.title AS title,
           u.provider AS provider,
           u.model AS model,
           COUNT(*) AS turns,
           COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
           COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
           COALESCE(SUM(u.input_cost_usd), 0) AS input_cost,
           COALESCE(SUM(u.output_cost_usd), 0) AS output_cost,
           SUM(CASE WHEN u.input_cost_usd IS NULL OR u.output_cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_turns
         FROM usage_log u
         JOIN sessions s ON s.id = u.session_id
         ${sessionId !== undefined ? "WHERE u.session_id = ?" : ""}
         GROUP BY u.session_id, u.provider, u.model
         ORDER BY u.session_id, u.provider, u.model`,
      )
      .all(...(sessionId !== undefined ? [sessionId] : [])) as Array<{
      session_id: string;
      title: string;
      provider: string;
      model: string;
      turns: number;
      input_tokens: number;
      output_tokens: number;
      input_cost: number;
      output_cost: number;
      unpriced_turns: number;
    }>;

    const bySession = new Map<string, UsageBreakdown>();
    for (const row of rows) {
      let breakdown = bySession.get(row.session_id);
      if (!breakdown) {
        breakdown = {
          sessionId: row.session_id,
          title: row.title,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          unpricedTurns: 0,
          byModel: [],
        };
        bySession.set(row.session_id, breakdown);
      }
      const model: UsageModelBreakdown = {
        provider: row.provider,
        model: row.model,
        turns: row.turns,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        costUsd: row.input_cost + row.output_cost,
        unpricedTurns: row.unpriced_turns,
      };
      breakdown.byModel.push(model);
      breakdown.turns += model.turns;
      breakdown.inputTokens += model.inputTokens;
      breakdown.outputTokens += model.outputTokens;
      breakdown.costUsd += model.costUsd;
      breakdown.unpricedTurns += model.unpricedTurns;
    }
    return [...bySession.values()].sort((a, b) => a.title.localeCompare(b.title));
  }

  /** Raw message matches used by session search (snippets built by the core). */
  searchMessages(
    query: string,
    limit = 50,
  ): Array<{
    messageId: string;
    sessionId: string;
    sessionTitle: string;
    role: Message["role"];
    content: ContentBlock[];
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT m.id AS id, m.session_id AS session_id, s.title AS title, m.role AS role,
                m.content AS content, m.created_at AS created_at
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.content LIKE ? ESCAPE '\\' COLLATE NOCASE
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(`%${escapeLike(query)}%`, limit) as Array<{
      id: string;
      session_id: string;
      title: string;
      role: string;
      content: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      messageId: row.id,
      sessionId: row.session_id,
      sessionTitle: row.title,
      role: row.role as Message["role"],
      content: JSON.parse(row.content) as ContentBlock[],
      createdAt: row.created_at,
    }));
  }
}

/** Escape LIKE wildcards so a search for `%` or `_` is literal. */
function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    workdir: row.workdir,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    workdir: row.workdir,
    backend: row.backend === "opencode" ? "opencode" : "native",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
