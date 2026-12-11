import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SESSION_LIMITS, SessionMessageSchema } from '@promptsheon/shared';

/** One conversation message: a role and its text blocks. */
export type SessionMessage = z.infer<typeof SessionMessageSchema>;

/** A conversation session: its organization, messages in order, application state and timestamps. */
export interface ConversationSession {
  sessionId: string;
  organizationId: string;
  messages: SessionMessage[];
  appState: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Raised when an append would take a session past {@link SESSION_LIMITS.maxMessagesPerSession}. HTTP 409. */
export class SessionFullError extends Error {
  readonly statusCode = 409;

  constructor(sessionId: string) {
    super(`session ${sessionId} already holds the maximum of ${SESSION_LIMITS.maxMessagesPerSession} messages`);
    this.name = 'SessionFullError';
  }
}

const SessionRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  app_state_json: z.string(),
  message_count: z.number().int().nonnegative(),
  created_at: z.string(),
  updated_at: z.string(),
});

const MessageRowSchema = z.object({ role: z.enum(['user', 'assistant']), content_json: z.string() });

const AppStateSchema = z.record(z.string(), z.unknown());

/**
 * Conversation sessions in SQLite. Every read and write is scoped by
 * organization: another organization's session behaves exactly like a
 * missing one. An append is one transaction, so a crash leaves either all
 * of its messages or none.
 */
export class ConversationSessionRepo {
  constructor(private readonly db: Database.Database) {}

  /** Creates an empty session owned by `organizationId`. */
  create(organizationId: string, createdAt = new Date().toISOString()): ConversationSession {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO conversation_sessions (id, organization_id, created_at, updated_at) VALUES (?, ?, ?, ?)
    `).run(id, organizationId, createdAt, createdAt);
    return { sessionId: id, organizationId, messages: [], appState: {}, createdAt, updatedAt: createdAt };
  }

  /** The organization's session, or null when it does not exist in that organization. */
  get(sessionId: string, organizationId: string): ConversationSession | null {
    const row = this.db.prepare('SELECT * FROM conversation_sessions WHERE id = ? AND organization_id = ?').get(sessionId, organizationId);
    return row === undefined ? null : this.hydrate(SessionRowSchema.parse(row));
  }

  /**
   * Appends to the organization's session; null when it does not exist in
   * that organization.
   *
   * @throws SessionFullError when the session would exceed its message limit.
   */
  appendMessages(sessionId: string, organizationId: string, messages: readonly SessionMessage[]): ConversationSession | null {
    const validated = messages.map((message) => SessionMessageSchema.parse(message));
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM conversation_sessions WHERE id = ? AND organization_id = ?').get(sessionId, organizationId);
      if (row === undefined) return null;
      const session = SessionRowSchema.parse(row);
      if (session.message_count + validated.length > SESSION_LIMITS.maxMessagesPerSession) throw new SessionFullError(sessionId);
      const now = new Date().toISOString();
      const insert = this.db.prepare(`
        INSERT INTO conversation_session_messages (session_id, seq, role, content_json, created_at) VALUES (?, ?, ?, ?, ?)
      `);
      validated.forEach((message, index) => {
        insert.run(sessionId, session.message_count + index, message.role, JSON.stringify(message.content), now);
      });
      this.db.prepare('UPDATE conversation_sessions SET message_count = ?, updated_at = ? WHERE id = ?')
        .run(session.message_count + validated.length, now, sessionId);
      return this.get(sessionId, organizationId);
    })();
  }

  /** Deletes the organization's session and its messages; false when it does not exist in that organization. */
  delete(sessionId: string, organizationId: string): boolean {
    return this.db.prepare('DELETE FROM conversation_sessions WHERE id = ? AND organization_id = ?').run(sessionId, organizationId).changes === 1;
  }

  /** The organization's sessions, oldest first. */
  list(organizationId: string): ConversationSession[] {
    return this.db.prepare('SELECT * FROM conversation_sessions WHERE organization_id = ? ORDER BY created_at, id')
      .all(organizationId)
      .map((row) => this.hydrate(SessionRowSchema.parse(row)));
  }

  /**
   * Stores a session exported from the earlier file store under its own id,
   * unless one with that id exists. Returns whether it was imported.
   */
  importSession(session: ConversationSession): boolean {
    return this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM conversation_sessions WHERE id = ?').get(session.sessionId) !== undefined) return false;
      const messages = session.messages.map((message) => SessionMessageSchema.parse(message));
      this.db.prepare(`
        INSERT INTO conversation_sessions (id, organization_id, app_state_json, message_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      `).run(session.sessionId, session.organizationId, JSON.stringify(session.appState), messages.length, session.createdAt, session.updatedAt);
      const insert = this.db.prepare(`
        INSERT INTO conversation_session_messages (session_id, seq, role, content_json, created_at) VALUES (?, ?, ?, ?, ?)
      `);
      messages.forEach((message, index) => insert.run(session.sessionId, index, message.role, JSON.stringify(message.content), session.updatedAt));
      return true;
    })();
  }

  private hydrate(row: z.infer<typeof SessionRowSchema>): ConversationSession {
    const messages = this.db.prepare('SELECT role, content_json FROM conversation_session_messages WHERE session_id = ? ORDER BY seq')
      .all(row.id)
      .map((raw) => {
        const message = MessageRowSchema.parse(raw);
        return SessionMessageSchema.parse({ role: message.role, content: JSON.parse(message.content_json) });
      });
    return {
      sessionId: row.id,
      organizationId: row.organization_id,
      messages,
      appState: AppStateSchema.parse(JSON.parse(row.app_state_json)),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
