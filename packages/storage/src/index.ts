import type {
  ContentBlock,
  Message,
  PermissionRule,
  Session,
  SessionUsage,
  Usage,
} from "@jd/contracts";
import Database from "better-sqlite3";
import { openDatabase } from "./db";

interface SessionRow {
  id: string;
  title: string;
  workdir: string;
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

  // ---- Sessions ----

  createSession(input: { id: string; workdir: string; title?: string; now: string }): Session {
    const now = input.now;
    this.db
      .prepare(
        "INSERT INTO sessions (id, title, workdir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.id, input.title ?? "", input.workdir, now, now);
    return {
      id: input.id,
      title: input.title ?? "",
      workdir: input.workdir,
      createdAt: now,
      updatedAt: now,
    };
  }

  listSessions(): Session[] {
    const rows = this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as
      SessionRow[];
    return rows.map(toSession);
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
      | SessionRow
      | undefined;
    return row ? toSession(row) : null;
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  setSessionTitle(id: string, title: string): void {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  private touch(id: string, now: string): void {
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, id);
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
    const rows = this.db.prepare("SELECT * FROM permission_rules ORDER BY id ASC").all() as
      RuleRow[];
    return rows.map((row) => ({
      tool: row.tool,
      pattern: row.pattern,
      effect: row.effect as PermissionRule["effect"],
      scope: row.scope as PermissionRule["scope"],
      createdAt: row.created_at,
    }));
  }

  // ---- Usage ----

  appendUsage(
    input: {
      sessionId: string;
      provider: string;
      model: string;
      usage: Usage;
    },
    now: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO usage_log (session_id, provider, model, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.sessionId,
        input.provider,
        input.model,
        input.usage.inputTokens,
        input.usage.outputTokens,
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
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    title: row.title,
    workdir: row.workdir,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
