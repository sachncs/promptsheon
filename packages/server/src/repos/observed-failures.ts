import type Database from 'better-sqlite3';
import { z } from 'zod';
import { JUDGE_PASS_THRESHOLD } from '../evaluation/judge.js';

/** Where a failure was observed. */
export type FailureSource = 'execution' | 'evaluation' | 'judge';

/**
 * One time a capability fell short: a run that errored, a release
 * evaluation case that failed, or a live run the auto-eval judge scored
 * below passing. Texts are stored as written; callers clip them.
 */
export interface ObservedFailure {
  /** Unique across sources: the source, a colon, and the row id. */
  id: string;
  source: FailureSource;
  input: string;
  output: string;
  /** What the case expected; null for live runs, which have no expectation. */
  expected: string | null;
  /** The error or the judge's reasoning. */
  reason: string;
  observedAt: string;
}

const FailureRowSchema = z.object({
  id: z.string(),
  input: z.string().nullable(),
  output: z.string().nullable(),
  expected: z.string().nullable(),
  reason: z.string().nullable(),
  observedAt: z.string(),
});

/** Joins that keep a capability to its organization; every query below ends in them. */
const CAPABILITY_IN_ORG = `JOIN capabilities c ON c.id = v.capability_id
  JOIN projects p ON p.id = c.project_id
  JOIN workspaces w ON w.id = p.workspace_id`;

const FAILED_EXECUTIONS = `SELECT e.id AS id, e.inputs AS input, e.outputs AS output, NULL AS expected, e.error AS reason, e.timestamp AS observedAt
  FROM executions e JOIN capability_versions v ON v.id = e.capability_version_id ${CAPABILITY_IN_ORG}
  WHERE c.id = ? AND w.org_id = ? AND e.error != '' AND e.timestamp >= ?
  ORDER BY e.timestamp DESC, e.id LIMIT ?`;

/** Failed cases of release evaluations. Sealed datasets are left out: a held-out test must never become material to learn from. */
const FAILED_EVALUATION_CASES = `SELECT res.id AS id, dc.inputs AS input, res.actual AS output, dc.expected AS expected, res.error AS reason, run.started_at AS observedAt
  FROM eval_results res
  JOIN eval_runs run ON run.id = res.run_id
  JOIN datasets d ON d.id = run.dataset_id
  JOIN releases v ON v.id = run.release_id ${CAPABILITY_IN_ORG}
  LEFT JOIN dataset_cases dc ON dc.id = res.case_id
  WHERE c.id = ? AND w.org_id = ? AND res.passed = 0 AND d.sealed = 0 AND run.started_at >= ?
  ORDER BY run.started_at DESC, res.id LIMIT ?`;

const POORLY_JUDGED_RUNS = `SELECT s.id AS id, e.inputs AS input, e.outputs AS output, NULL AS expected, s.rationale AS reason, s.created_at AS observedAt
  FROM trace_scores s
  JOIN trace_runs t ON t.id = s.trace_run_id
  JOIN executions e ON e.id = t.execution_id
  JOIN capability_versions v ON v.id = e.capability_version_id ${CAPABILITY_IN_ORG}
  WHERE c.id = ? AND w.org_id = ? AND t.organization_id = w.org_id
    AND s.name = 'judge_score' AND s.value IS NOT NULL AND s.value < ? AND s.created_at >= ?
  ORDER BY s.created_at DESC, s.id LIMIT ?`;

/**
 * Reads the recent failures of one capability, from runs, release
 * evaluations and live judge scores. Every read is scoped to the
 * organization that owns the capability.
 */
export class ObservedFailureRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Failures observed at or after `since` (ISO time), newest first, at most
   * `limit` of them across all sources; ties break on id, so the same rows
   * always come back in the same order.
   */
  recentForCapability(organizationId: string, capabilityId: string, options: { since: string; limit: number }): ObservedFailure[] {
    const { since, limit } = options;
    const failures = [
      ...this.read('execution', FAILED_EXECUTIONS, [capabilityId, organizationId, since, limit]),
      ...this.read('evaluation', FAILED_EVALUATION_CASES, [capabilityId, organizationId, since, limit]),
      ...this.read('judge', POORLY_JUDGED_RUNS, [capabilityId, organizationId, JUDGE_PASS_THRESHOLD, since, limit]),
    ];
    return failures
      .sort((a, b) => (a.observedAt === b.observedAt ? a.id.localeCompare(b.id) : b.observedAt.localeCompare(a.observedAt)))
      .slice(0, limit);
  }

  private read(source: FailureSource, sql: string, params: unknown[]): ObservedFailure[] {
    return this.db.prepare(sql).all(...params).map((row) => {
      const value = FailureRowSchema.parse(row);
      return {
        id: `${source}:${value.id}`,
        source,
        input: value.input ?? '',
        output: value.output ?? '',
        expected: value.expected,
        reason: value.reason ?? '',
        observedAt: value.observedAt,
      };
    });
  }
}
