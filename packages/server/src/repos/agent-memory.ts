import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Who an agent memory is shared with: one caller's runs, or every caller of the agent version. */
export type MemoryScope = 'session' | 'persistent';

/** Whether a memory may be read back: a quarantined one came from a run that read flagged content. */
export type MemoryStatus = 'kept' | 'quarantined';

/** Which memories a run of an agent version reads and writes. */
export interface MemoryOwner {
  organizationId: string;
  workspaceId: string;
  agentHash: string;
  scope: MemoryScope;
  /** The caller; required for `session` scope and ignored for `persistent`. */
  actorId: string | null;
}

/** One stored memory: a completed run's output, tied to that run. */
export interface AgentMemory {
  id: string;
  executionId: string;
  content: string;
  outputHash: string;
  status: MemoryStatus;
  createdAt: string;
  expiresAt: string | null;
}

/** A memory to store: run `executionId`'s output and when it stops being read back. */
export type NewAgentMemory = Omit<AgentMemory, 'id'>;

/** Raised when a session-scoped memory has no caller to belong to. */
export class MemoryOwnerError extends Error {
  constructor() {
    super('session memory belongs to a caller, but the run has none');
    this.name = 'MemoryOwnerError';
  }
}

const COLUMNS = 'id, execution_id, content, output_hash, status, created_at, expires_at';
const OWNED_BY = 'organization_id = ? AND workspace_id = ? AND agent_hash = ? AND scope = ? AND actor_id IS ?';

const MemoryRowSchema = z.object({
  id: z.string(),
  execution_id: z.string(),
  content: z.string(),
  output_hash: z.string(),
  status: z.enum(['kept', 'quarantined']),
  created_at: z.string(),
  expires_at: z.string().nullable(),
});

/** A stored memory as an inspector sees it: who it is shared with, and the person whose run wrote it, when known. */
export interface StoredAgentMemory extends AgentMemory {
  scope: MemoryScope;
  /** The caller of the run that wrote it; null when the run had none or is gone. */
  writerId: string | null;
  writerEmail: string | null;
}

const StoredMemoryRowSchema = z.object({
  scope: z.enum(['session', 'persistent']),
  writer_id: z.string().nullable(),
  writer_email: z.string().nullable(),
});

function toMemory(row: unknown): AgentMemory {
  const parsed = MemoryRowSchema.parse(row);
  return {
    id: parsed.id,
    executionId: parsed.execution_id,
    content: parsed.content,
    outputHash: parsed.output_hash,
    status: parsed.status,
    createdAt: parsed.created_at,
    expiresAt: parsed.expires_at,
  };
}

/** The owner as query parameters for {@link OWNED_BY}: the caller only for session scope. */
function ownerParams(owner: MemoryOwner): [string, string, string, MemoryScope, string | null] {
  if (owner.scope === 'session' && !owner.actorId) throw new MemoryOwnerError();
  return [owner.organizationId, owner.workspaceId, owner.agentHash, owner.scope, owner.scope === 'session' ? owner.actorId : null];
}

/**
 * Agent memories in SQLite. Every read is scoped by organization, workspace,
 * agent version, scope and, for session scope, caller: another owner's
 * memory behaves exactly like a missing one. Expired memories are never
 * read back, and each store deletes the organization's expired ones.
 */
export class AgentMemoryRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Stores a run's output for `owner`. A run is stored at most once; storing
   * it again returns the existing memory unchanged.
   */
  store(owner: MemoryOwner, entry: NewAgentMemory): AgentMemory {
    const params = ownerParams(owner);
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM agent_memories WHERE organization_id = ? AND expires_at IS NOT NULL AND expires_at <= ?')
        .run(owner.organizationId, entry.createdAt);
      this.db.prepare(`
        INSERT INTO agent_memories (id, organization_id, workspace_id, agent_hash, scope, actor_id, execution_id, content, output_hash, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (organization_id, execution_id) DO NOTHING
      `).run(randomUUID(), ...params, entry.executionId, entry.content, entry.outputHash, entry.status, entry.createdAt, entry.expiresAt);
      return toMemory(this.db.prepare(`SELECT ${COLUMNS} FROM agent_memories WHERE organization_id = ? AND execution_id = ?`)
        .get(owner.organizationId, entry.executionId));
    })();
  }

  /** The owner's newest kept, unexpired memories at `now`, at most `limit`, oldest first. */
  recall(owner: MemoryOwner, now: string, limit: number): AgentMemory[] {
    const rows = this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_memories
      WHERE ${OWNED_BY} AND status = 'kept' AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...ownerParams(owner), now, limit);
    return rows.map(toMemory).reverse();
  }

  /**
   * Every memory an organization's agent version holds in one workspace,
   * newest first and at most `limit`, expired and quarantined ones included,
   * each with the run that wrote it and the person that run was for.
   */
  listForAgentInOrg(organizationId: string, workspaceId: string, agentHash: string, limit: number): StoredAgentMemory[] {
    const rows = this.db.prepare(`
      SELECT m.id, m.execution_id, m.content, m.output_hash, m.status, m.created_at, m.expires_at, m.scope,
        COALESCE(m.actor_id, j.actor_id) AS writer_id, u.email AS writer_email
      FROM agent_memories m
      LEFT JOIN execution_jobs j ON j.id = m.execution_id AND j.organization_id = m.organization_id
      LEFT JOIN users u ON u.id = COALESCE(m.actor_id, j.actor_id)
      WHERE m.organization_id = ? AND m.workspace_id = ? AND m.agent_hash = ?
      ORDER BY m.created_at DESC, m.id DESC LIMIT ?
    `).all(organizationId, workspaceId, agentHash, limit);
    return rows.map((row) => {
      const writer = StoredMemoryRowSchema.parse(row);
      return { ...toMemory(row), scope: writer.scope, writerId: writer.writer_id, writerEmail: writer.writer_email };
    });
  }

  /**
   * Deletes memory `id` of an organization's agent version in one workspace
   * and returns what it held, or null when that agent holds no such memory
   * there: another organization's, workspace's or agent's memory reads as
   * missing and is left alone.
   */
  removeForAgentInOrg(organizationId: string, workspaceId: string, agentHash: string, id: string): AgentMemory | null {
    const row = this.db.prepare(`
      DELETE FROM agent_memories WHERE id = ? AND organization_id = ? AND workspace_id = ? AND agent_hash = ?
      RETURNING ${COLUMNS}
    `).get(id, organizationId, workspaceId, agentHash);
    return row === undefined ? null : toMemory(row);
  }
}

