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
}
