import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Every trigger a cycle may have, in the order the database's CHECK constraint lists them. */
export const SELF_EVOLVE_TRIGGERS = ['manual', 'regression', 'schedule', 'observer'] as const;

/**
 * What started a cycle: an operator, the regression monitor, a cron
 * schedule, or the observer after it mined failure modes from recent failures.
 */
export type SelfEvolveTrigger = typeof SELF_EVOLVE_TRIGGERS[number];

/**
 * Where a cycle ended up.
 * - `running`: still executing.
 * - `healthy`: the active release already meets the capability's minimum score.
 * - `proposed`: a revision beat the release on held-out cases and was filed as a mutation proposal.
 * - `no_improvement`: no revision beat the release by the required margin.
 * - `failed`: the cycle could not finish (scoring outage, budget, restart, invalid manifest).
 */
export type SelfEvolveCycleStatus = 'running' | 'healthy' | 'proposed' | 'no_improvement' | 'failed';

/** One self-evolve cycle of a capability. Times are epoch milliseconds. */
export interface SelfEvolveCycle {
  id: string;
  organizationId: string;
  capabilityId: string;
  trigger: SelfEvolveTrigger;
  status: SelfEvolveCycleStatus;
  releaseId: string;
  sourceHash: string;
  baselineScore: number | null;
  candidateScore: number | null;
  candidateHash: string | null;
  proposalId: string | null;
  costUsd: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** Terminal fields written when a cycle finishes. */
export interface SelfEvolveCycleOutcome {
  status: Exclude<SelfEvolveCycleStatus, 'running'>;
  baselineScore?: number | null;
  candidateScore?: number | null;
  candidateHash?: string | null;
  proposalId?: string | null;
  costUsd?: number;
  error?: string | null;
}

/** Raised when a capability already has a running cycle. */
export class SelfEvolveCycleInProgressError extends Error {
  constructor(capabilityId: string) {
    super(`a self-evolve cycle is already running for capability ${capabilityId}`);
    this.name = 'SelfEvolveCycleInProgressError';
  }
}

const CycleRowSchema = z.object({
  id: z.string(),
  org_id: z.string(),
  capability_id: z.string(),
  trigger: z.enum(SELF_EVOLVE_TRIGGERS),
  status: z.enum(['running', 'healthy', 'proposed', 'no_improvement', 'failed']),
  release_id: z.string(),
  source_hash: z.string(),
  baseline_score: z.number().nullable(),
  candidate_score: z.number().nullable(),
  candidate_hash: z.string().nullable(),
  proposal_id: z.string().nullable(),
  cost_usd: z.number(),
  error: z.string().nullable(),
  started_at: z.number().int(),
  finished_at: z.number().int().nullable(),
});

function toCycle(row: unknown): SelfEvolveCycle {
  const r = CycleRowSchema.parse(row);
  return {
    id: r.id,
    organizationId: r.org_id,
    capabilityId: r.capability_id,
    trigger: r.trigger,
    status: r.status,
    releaseId: r.release_id,
    sourceHash: r.source_hash,
    baselineScore: r.baseline_score,
    candidateScore: r.candidate_score,
    candidateHash: r.candidate_hash,
    proposalId: r.proposal_id,
    costUsd: r.cost_usd,
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

const CountRowSchema = z.object({ n: z.number().int() });

/** Persists self-evolve cycles; every read is scoped to an organization. */
export class SelfEvolveCycleRepo {
  /** @param now Clock in epoch milliseconds; injectable for deterministic tests. */
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  /**
   * Records a new running cycle.
   *
   * @throws SelfEvolveCycleInProgressError when the capability already has one.
   */
  start(input: { organizationId: string; capabilityId: string; trigger: SelfEvolveTrigger; releaseId: string; sourceHash: string }): SelfEvolveCycle {
    const id = randomUUID();
    try {
      this.db.prepare(
        `INSERT INTO self_evolve_cycles (id, org_id, capability_id, trigger, status, release_id, source_hash, started_at, heartbeat_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
      ).run(id, input.organizationId, input.capabilityId, input.trigger, input.releaseId, input.sourceHash, this.now(), this.now());
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new SelfEvolveCycleInProgressError(input.capabilityId);
      }
      throw error;
    }
    return toCycle(this.db.prepare('SELECT * FROM self_evolve_cycles WHERE id = ?').get(id));
  }

  /** Writes a running cycle's outcome. Returns null if the cycle is not running. */
  finish(id: string, outcome: SelfEvolveCycleOutcome): SelfEvolveCycle | null {
    const changed = this.db.prepare(
      `UPDATE self_evolve_cycles
       SET status = ?, baseline_score = ?, candidate_score = ?, candidate_hash = ?, proposal_id = ?, cost_usd = ?, error = ?, finished_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run(
      outcome.status,
      outcome.baselineScore ?? null,
      outcome.candidateScore ?? null,
      outcome.candidateHash ?? null,
      outcome.proposalId ?? null,
      outcome.costUsd ?? 0,
      outcome.error ?? null,
      this.now(),
      id,
    ).changes;
    if (changed === 0) return null;
    return toCycle(this.db.prepare('SELECT * FROM self_evolve_cycles WHERE id = ?').get(id));
  }

  /** The most recent cycle of a capability, or null. */
  latest(capabilityId: string, organizationId: string): SelfEvolveCycle | null {
    const row = this.db.prepare(
      'SELECT * FROM self_evolve_cycles WHERE capability_id = ? AND org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
    ).get(capabilityId, organizationId);
    return row ? toCycle(row) : null;
  }

  /** Cycles of a capability, newest first. */
  list(capabilityId: string, organizationId: string, limit: number): SelfEvolveCycle[] {
    return this.db.prepare(
      'SELECT * FROM self_evolve_cycles WHERE capability_id = ? AND org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
    ).all(capabilityId, organizationId, limit).map(toCycle);
  }

  /** Cycles of a capability that filed a mutation proposal, newest first. */
  listProposed(capabilityId: string, organizationId: string, limit: number): SelfEvolveCycle[] {
    return this.db.prepare(
      `SELECT * FROM self_evolve_cycles WHERE capability_id = ? AND org_id = ? AND status = 'proposed' AND proposal_id IS NOT NULL
       ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(capabilityId, organizationId, limit).map(toCycle);
  }

  /** Number of cycles of a capability that have finished, with any outcome. */
  countFinished(capabilityId: string, organizationId: string): number {
    return CountRowSchema.parse(this.db.prepare(
      "SELECT COUNT(*) AS n FROM self_evolve_cycles WHERE capability_id = ? AND org_id = ? AND status != 'running'",
    ).get(capabilityId, organizationId)).n;
  }

  /** Number of revisions filed as proposals against one release. */
  countProposedForRelease(capabilityId: string, organizationId: string, releaseId: string): number {
    return CountRowSchema.parse(this.db.prepare(
      "SELECT COUNT(*) AS n FROM self_evolve_cycles WHERE capability_id = ? AND org_id = ? AND release_id = ? AND status = 'proposed'",
    ).get(capabilityId, organizationId, releaseId)).n;
  }

  /** Records that a running cycle's process is alive. Returns false once the cycle is no longer running. */
  heartbeat(id: string): boolean {
    return this.db.prepare("UPDATE self_evolve_cycles SET heartbeat_at = ? WHERE id = ? AND status = 'running'")
      .run(this.now(), id).changes === 1;
  }

  /**
   * Marks failed every running cycle whose heartbeat is older than
   * `staleAfterMs`. A cycle runs in the process that started it, so one whose
   * process stopped beating can never finish; a cycle another live replica is
   * running keeps beating and is left alone.
   *
   * @returns the cycles reconciled, as they now stand.
   */
  failInterrupted(staleAfterMs: number): SelfEvolveCycle[] {
    return this.db.prepare(
      `UPDATE self_evolve_cycles SET status = 'failed', error = 'interrupted: the server running it stopped', finished_at = ?
       WHERE status = 'running' AND COALESCE(heartbeat_at, started_at) < ?
       RETURNING *`,
    ).all(this.now(), this.now() - staleAfterMs).map(toCycle);
  }
}
