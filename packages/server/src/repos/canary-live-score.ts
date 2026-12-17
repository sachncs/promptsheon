import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Which side of a canary's live-traffic comparison a sampled run is on. */
export type LiveArm = 'canary' | 'stable';

/**
 * How a sampled live run scored: `pass` or `fail` when scored, `error` when
 * the scorer could not score it (a refused or failed judge call), and
 * `unscored` when the scorer needs a reference answer and none was known.
 */
export type LiveOutcome = 'pass' | 'fail' | 'error' | 'unscored';

/** One sampled live run of a canary or of its stable release, as scored. */
export interface CanaryLiveScore {
  id: string;
  organizationId: string;
  canaryReleaseId: string;
  /** The release that served the run: the canary, or its stable release. */
  releaseId: string;
  arm: LiveArm;
  executionJobId: string;
  scorer: string;
  outcome: LiveOutcome;
  reason: string;
  costUsd: number;
  scoredAt: string;
}

const RowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  canary_release_id: z.string(),
  release_id: z.string(),
  arm: z.enum(['canary', 'stable']),
  execution_job_id: z.string(),
  scorer: z.string(),
  outcome: z.enum(['pass', 'fail', 'error', 'unscored']),
  reason: z.string(),
  cost_usd: z.number(),
  scored_at: z.string(),
});

function toScore(row: unknown): CanaryLiveScore {
  const value = RowSchema.parse(row);
  return {
    id: value.id,
    organizationId: value.organization_id,
    canaryReleaseId: value.canary_release_id,
    releaseId: value.release_id,
    arm: value.arm,
    executionJobId: value.execution_job_id,
    scorer: value.scorer,
    outcome: value.outcome,
    reason: value.reason,
    costUsd: value.cost_usd,
    scoredAt: value.scored_at,
  };
}

/** Persists the scores of sampled live runs that a canary's live-traffic comparison reads. */
export class CanaryLiveScoreRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Records one sampled run's score. A run is scored once: a second score of
   * the same job is ignored and null returned.
   */
  record(input: Omit<CanaryLiveScore, 'id'>): CanaryLiveScore | null {
    const id = randomUUID();
    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO canary_live_scores
        (id, organization_id, canary_release_id, release_id, arm, execution_job_id, scorer, outcome, reason, cost_usd, scored_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.organizationId, input.canaryReleaseId, input.releaseId, input.arm, input.executionJobId,
      input.scorer, input.outcome, input.reason, input.costUsd, input.scoredAt);
    return inserted.changes === 1 ? { id, ...input } : null;
  }

  /**
   * The organization's scores for canary `canaryReleaseId`, both arms, oldest
   * first; with `since` (an ISO time), only those scored at or after it.
   */
  listForCanaryInOrg(canaryReleaseId: string, organizationId: string, since: string | null): CanaryLiveScore[] {
    return this.db.prepare(`
      SELECT * FROM canary_live_scores
      WHERE organization_id = ? AND canary_release_id = ? AND (? IS NULL OR scored_at >= ?)
      ORDER BY scored_at ASC, rowid ASC
    `).all(organizationId, canaryReleaseId, since, since).map(toScore);
  }
}
