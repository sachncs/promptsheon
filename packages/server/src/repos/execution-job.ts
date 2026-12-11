import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertExecutionTransition, isTerminalExecutionState, type ExecutionState } from '@promptsheon/shared';
import { NotFoundError } from '@promptsheon/shared';

/**
 * How a manifest-run job runs its manifest: the content hash, the release
 * picked when it was submitted (null for a preview of a draft), the
 * environment and the caller's trace id.
 */
export interface ManifestRun {
  manifestHash: string;
  environment: string;
  releaseId: string | null;
  preview: boolean;
  traceId: string | null;
}

const ManifestRunSchema = z.strictObject({
  manifestHash: z.string().min(1),
  environment: z.string().min(1),
  releaseId: z.string().min(1).nullable(),
  preview: z.boolean(),
  traceId: z.string().min(1).nullable(),
});

/**
 * A durable execution job: a published agent specification in a workspace
 * (`agent-specification`), or a manifest DAG of the organization
 * (`manifest-run`).
 */
export type ExecutionJob = ExecutionJobRecord & (
  | { kind: 'agent-specification'; workspaceId: string; agentHash: string; manifestRun: null }
  | { kind: 'manifest-run'; workspaceId: null; agentHash: null; manifestRun: ManifestRun }
);

/** An agent-specification job. */
export type AgentSpecificationJob = Extract<ExecutionJob, { kind: 'agent-specification' }>;

/** A manifest-run job. */
export type ManifestRunJob = Extract<ExecutionJob, { kind: 'manifest-run' }>;

/**
 * The fields every durable execution job has: its input, lifecycle state,
 * attempts, lease, result or error and timestamps.
 */
interface ExecutionJobRecord {
  id: string;
  organizationId: string;
  actorId: string | null;
  inputHash: string;
  inputJson: string;
  idempotencyKey: string;
  state: ExecutionState;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/**
 * The fence of one claimed attempt: the worker that holds the lease and the
 * attempt number its claim produced. Every write a worker makes on behalf of
 * an attempt carries it, and the database refuses the write once another
 * claim has superseded the attempt, so a worker whose lease expired cannot
 * complete, requeue or checkpoint a job another worker now runs. The attempt
 * number matters as well as the owner: the same worker can reclaim its own
 * expired job.
 */
export interface ExecutionLease {
  owner: string;
  attempt: number;
}

/** Raised when a write is fenced off because its attempt no longer holds the job's lease. */
export class ExecutionLeaseLostError extends Error {
  constructor(executionId: string) {
    super(`execution ${executionId} is no longer leased to this attempt`);
    this.name = 'ExecutionLeaseLostError';
  }
}

/** How an attempt ended; `retried` means it failed and the job went back to the queue. */
export type ExecutionAttemptOutcome = 'completed' | 'failed' | 'timed-out' | 'retried' | 'cancelled' | 'lease-expired';

/** One claimed attempt of a job: the worker that ran it, when, and how it ended (null while running). */
export interface ExecutionAttempt {
  attempt: number;
  workerId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: ExecutionAttemptOutcome | null;
  error: string | null;
}

/** The attempt outcome a job transition out of `running` records. */
const ATTEMPT_OUTCOME_OF: Partial<Record<ExecutionState, ExecutionAttemptOutcome>> = {
  completed: 'completed',
  failed: 'failed',
  'timed-out': 'timed-out',
  queued: 'retried',
  cancelled: 'cancelled',
};

/** Job counts per state and the age of the oldest queued job. */
export interface ExecutionQueueMetrics {
  queued: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  partiallyCompleted: number;
  oldestQueuedAt: string | null;
}

/** Raised when an idempotency key is reused with a different agent or input. HTTP 409. */
export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;

  constructor(key: string) {
    super(`idempotency key already belongs to a different execution request: ${key}`);
    this.name = 'IdempotencyConflictError';
  }
}

/** Raised when the queue is full and a job cannot be admitted. HTTP 429. */
export class ExecutionQueueCapacityError extends Error {
  readonly statusCode = 429;

  constructor(limit: number) {
    super(`execution queue capacity reached (${limit} pending jobs)`);
    this.name = 'ExecutionQueueCapacityError';
  }
}

interface JobRow {
  id: string;
  organization_id: string;
  actor_id: string | null;
  kind: 'agent-specification' | 'manifest-run';
  workspace_id: string | null;
  agent_hash: string | null;
  manifest_run_json: string | null;
  input_hash: string;
  input_json: string;
  idempotency_key: string;
  state: ExecutionState;
  attempts: number;
  max_attempts: number;
  available_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

/** SQLite-backed durable queue metadata and idempotent lifecycle transitions. */
export class ExecutionJobRepo {
  constructor(private readonly db: Database.Database, private readonly maxPendingJobsPerOrganization = 10_000) {}

  /**
   * Queue a job, or return the organization's job with the same idempotency
   * key when its target and input match.
   *
   * @throws IdempotencyConflictError when the key names a job with another target or input.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  enqueue(input: (
    | { workspaceId: string; agentHash: string; manifestRun?: undefined }
    | { manifestRun: ManifestRun; workspaceId?: undefined; agentHash?: undefined }
  ) & {
    /** The job's id; a fresh UUID when omitted. */
    id?: string;
    organizationId: string;
    actorId?: string | null;
    inputHash: string;
    inputJson: string;
    idempotencyKey: string;
    maxAttempts?: number;
    afterInsert?: (job: ExecutionJob) => void;
  }): ExecutionJob {
    return this.db.transaction(() => {
      const existing = this.db.prepare(
        'SELECT * FROM execution_jobs WHERE organization_id = ? AND idempotency_key = ?',
      ).get(input.organizationId, input.idempotencyKey) as JobRow | undefined;
      const manifestRunJson = input.manifestRun ? JSON.stringify(ManifestRunSchema.parse(input.manifestRun)) : null;
      if (existing) {
        const sameTarget = existing.agent_hash === (input.agentHash ?? null)
          && existing.manifest_run_json === manifestRunJson;
        if (!sameTarget || existing.input_hash !== input.inputHash) {
          throw new IdempotencyConflictError(input.idempotencyKey);
        }
        return toJob(existing);
      }
      const pending = this.db.prepare(
        "SELECT COUNT(*) AS count FROM execution_jobs WHERE organization_id = ? AND state IN ('queued', 'running')",
      ).get(input.organizationId) as { count: number };
      if (pending.count >= this.maxPendingJobsPerOrganization) throw new ExecutionQueueCapacityError(this.maxPendingJobsPerOrganization);
      const now = new Date().toISOString();
      const id = input.id ?? randomUUID();
      this.db.prepare(`
        INSERT INTO execution_jobs
          (id, organization_id, actor_id, kind, workspace_id, agent_hash, manifest_run_json, input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)
      `).run(id, input.organizationId, input.actorId ?? null, manifestRunJson ? 'manifest-run' : 'agent-specification',
        input.workspaceId ?? null, input.agentHash ?? null, manifestRunJson, input.inputHash, input.inputJson,
        input.idempotencyKey, input.maxAttempts ?? 3, now, now);
      const job = this.get(input.organizationId, id);
      input.afterInsert?.(job);
      return job;
    })();
  }

  findByIdempotency(organizationId: string, idempotencyKey: string): ExecutionJob | null {
    const row = this.db.prepare('SELECT * FROM execution_jobs WHERE organization_id = ? AND idempotency_key = ?').get(organizationId, idempotencyKey) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  get(organizationId: string, id: string): ExecutionJob {
    const row = this.db.prepare(
      'SELECT * FROM execution_jobs WHERE organization_id = ? AND id = ?',
    ).get(organizationId, id) as JobRow | undefined;
    if (!row) throw new NotFoundError('execution job', id);
    return toJob(row);
  }

  metrics(organizationId: string): ExecutionQueueMetrics {
    const rows = this.db.prepare(
      'SELECT state, COUNT(*) AS count FROM execution_jobs WHERE organization_id = ? GROUP BY state',
    ).all(organizationId) as Array<{ state: ExecutionState; count: number }>;
    const counts = new Map(rows.map((row) => [row.state, row.count]));
    const oldest = this.db.prepare(
      "SELECT MIN(created_at) AS created_at FROM execution_jobs WHERE organization_id = ? AND state = 'queued'",
    ).get(organizationId) as { created_at: string | null };
    return {
      queued: counts.get('queued') ?? 0,
      running: counts.get('running') ?? 0,
      completed: counts.get('completed') ?? 0,
      failed: counts.get('failed') ?? 0,
      cancelled: counts.get('cancelled') ?? 0,
      timedOut: counts.get('timed-out') ?? 0,
      partiallyCompleted: counts.get('partially-completed') ?? 0,
      oldestQueuedAt: oldest.created_at,
    };
  }

  claimNext(workerId: string, leaseMs: number, excludedOrganizations: readonly string[] = []): ExecutionJob | null {
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    return this.db.transaction(() => {
      const exclusion = excludedOrganizations.length > 0
        ? ` AND organization_id NOT IN (${excludedOrganizations.map(() => '?').join(', ')})`
        : '';
      // Two index-ordered lookups instead of one OR: SQLite serves an OR by
      // collecting every matching row and sorting, which made each claim cost
      // grow with queue depth. Each branch reads its oldest row from
      // idx_execution_jobs_state_created; the older of the two is claimed.
      // Left to itself the planner prefers the (state, available_at) index and sorts every available job.
      const queued = this.db.prepare(`
        SELECT * FROM execution_jobs INDEXED BY idx_execution_jobs_state_created
        WHERE state = 'queued' AND available_at <= ?${exclusion}
        ORDER BY created_at ASC
        LIMIT 1
      `).get(nowIso, ...excludedOrganizations) as JobRow | undefined;
      const expired = this.db.prepare(`
        SELECT * FROM execution_jobs
        WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?${exclusion}
        ORDER BY created_at ASC
        LIMIT 1
      `).get(nowIso, ...excludedOrganizations) as JobRow | undefined;
      const row = queued && expired ? (expired.created_at < queued.created_at ? expired : queued) : queued ?? expired;
      if (!row) return null;
      const result = this.db.prepare(`
        UPDATE execution_jobs
        SET state = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), error = NULL
        WHERE id = ? AND state = ?
      `).run(workerId, leaseUntil, nowIso, row.id, row.state);
      if (result.changes !== 1) return null;
      const claimed = this.get(row.organization_id, row.id);
      // Taking over an expired lease ends the attempt that held it.
      this.db.prepare(`
        UPDATE execution_attempts SET ended_at = ?, outcome = 'lease-expired', error = 'worker lease expired'
        WHERE job_id = ? AND ended_at IS NULL
      `).run(nowIso, claimed.id);
      // A released claim gives its attempt number back, so the next claim may reuse it.
      this.db.prepare(`
        INSERT OR REPLACE INTO execution_attempts (job_id, attempt, worker_id, started_at) VALUES (?, ?, ?, ?)
      `).run(claimed.id, claimed.attempts, workerId, nowIso);
      return claimed;
    })();
  }

  transition(organizationId: string, id: string, from: ExecutionState, to: ExecutionState, fields: {
    resultJson?: string | null;
    error?: string | null;
    availableAt?: string;
    leaseOwner?: string | null;
    leaseExpiresAt?: string | null;
    /** When given, the transition applies only while this attempt still holds the lease. */
    lease?: ExecutionLease;
  } = {}): ExecutionJob {
    assertExecutionTransition(from, to);
    const now = new Date().toISOString();
    const fence = fields.lease ? ' AND lease_owner = ? AND attempts = ?' : '';
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE execution_jobs
        SET state = ?, result_json = COALESCE(?, result_json), error = ?, available_at = COALESCE(?, available_at),
            lease_owner = ?, lease_expires_at = ?, completed_at = CASE WHEN ? IN ('completed', 'failed', 'cancelled', 'timed-out') THEN ? ELSE completed_at END
        WHERE organization_id = ? AND id = ? AND state = ?${fence}
      `).run(to, fields.resultJson ?? null, fields.error ?? null, fields.availableAt ?? null,
        fields.leaseOwner ?? null, fields.leaseExpiresAt ?? null, to, now, organizationId, id, from,
        ...(fields.lease ? [fields.lease.owner, fields.lease.attempt] : []));
      if (result.changes === 0) {
        if (fields.lease) throw new ExecutionLeaseLostError(id);
        throw new Error(`execution ${id} was not in expected state ${from}`);
      }
      const outcome = from === 'running' ? ATTEMPT_OUTCOME_OF[to] : undefined;
      if (outcome) {
        this.db.prepare(`
          UPDATE execution_attempts SET ended_at = ?, outcome = ?, error = ?
          WHERE job_id = ? AND ended_at IS NULL
        `).run(now, outcome, fields.error ?? null, id);
      }
      return this.get(organizationId, id);
    })();
  }

  /** Hands a claimed job back to the queue without counting the attempt. */
  releaseClaim(organizationId: string, id: string, lease: ExecutionLease, availableAt: string): ExecutionJob {
    const result = this.db.prepare(`
      UPDATE execution_jobs
      SET state = 'queued', attempts = MAX(0, attempts - 1), available_at = ?, lease_owner = NULL, lease_expires_at = NULL
      WHERE organization_id = ? AND id = ? AND state = 'running' AND lease_owner = ? AND attempts = ?
    `).run(availableAt, organizationId, id, lease.owner, lease.attempt);
    if (result.changes === 0) throw new ExecutionLeaseLostError(id);
    this.db.prepare('DELETE FROM execution_attempts WHERE job_id = ? AND attempt = ?').run(id, lease.attempt);
    return this.get(organizationId, id);
  }

  /** Extend an active worker lease without changing the execution state. */
  renewLease(organizationId: string, id: string, lease: ExecutionLease, leaseMs: number): boolean {
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const result = this.db.prepare(`
      UPDATE execution_jobs
      SET lease_expires_at = ?
      WHERE organization_id = ? AND id = ? AND state = 'running' AND lease_owner = ? AND attempts = ?
    `).run(leaseExpiresAt, organizationId, id, lease.owner, lease.attempt);
    return result.changes === 1;
  }

  /** Whether the attempt fenced by `lease` still runs the job (it was not cancelled, finished or taken over). */
  holdsLease(organizationId: string, id: string, lease: ExecutionLease): boolean {
    return this.db.prepare(`
      SELECT 1 FROM execution_jobs
      WHERE organization_id = ? AND id = ? AND state = 'running' AND lease_owner = ? AND attempts = ?
    `).get(organizationId, id, lease.owner, lease.attempt) !== undefined;
  }

  /** The organization's job's attempts, oldest first; empty for a job of another organization. */
  listAttempts(organizationId: string, id: string): ExecutionAttempt[] {
    const rows = this.db.prepare(`
      SELECT a.attempt, a.worker_id, a.started_at, a.ended_at, a.outcome, a.error
      FROM execution_attempts a JOIN execution_jobs j ON j.id = a.job_id
      WHERE j.organization_id = ? AND a.job_id = ?
      ORDER BY a.attempt
    `).all(organizationId, id) as Array<{
      attempt: number; worker_id: string; started_at: string; ended_at: string | null; outcome: ExecutionAttemptOutcome | null; error: string | null;
    }>;
    return rows.map((row) => ({
      attempt: row.attempt, workerId: row.worker_id, startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome, error: row.error,
    }));
  }

  cancel(organizationId: string, id: string): ExecutionJob {
    const current = this.get(organizationId, id);
    if (isTerminalExecutionState(current.state)) return current;
    return this.transition(organizationId, id, current.state, 'cancelled');
  }

  requeueExpired(now = new Date()): number {
    return this.db.transaction(() => {
      this.db.prepare(`
        UPDATE execution_attempts SET ended_at = ?, outcome = 'lease-expired', error = 'worker lease expired'
        WHERE ended_at IS NULL AND EXISTS (
          SELECT 1 FROM execution_jobs j
          WHERE j.id = execution_attempts.job_id AND j.attempts = execution_attempts.attempt
            AND j.state = 'running' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= ?
        )
      `).run(now.toISOString(), now.toISOString());
      const requeued = this.db.prepare(`
        UPDATE execution_jobs
        SET state = 'queued', available_at = ?, lease_owner = NULL, lease_expires_at = NULL, error = 'worker lease expired'
        WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts < max_attempts
      `).run(now.toISOString(), now.toISOString()).changes;
      this.db.prepare(`
        UPDATE execution_jobs
        SET state = 'failed', completed_at = ?, lease_owner = NULL, lease_expires_at = NULL, error = 'worker lease expired after maximum attempts'
        WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts >= max_attempts
      `).run(now.toISOString(), now.toISOString());
      return requeued;
    })();
  }
}

function toJob(row: JobRow): ExecutionJob {
  const record = toJobRecord(row);
  if (row.kind === 'manifest-run') {
    // The table's CHECK guarantees the JSON is present for this kind; the schema guards its shape.
    const manifestRun = ManifestRunSchema.parse(JSON.parse(row.manifest_run_json ?? 'null'));
    return { ...record, kind: 'manifest-run', workspaceId: null, agentHash: null, manifestRun };
  }
  if (row.workspace_id === null || row.agent_hash === null) {
    throw new Error(`execution job ${row.id} has no agent specification target`);
  }
  return { ...record, kind: 'agent-specification', workspaceId: row.workspace_id, agentHash: row.agent_hash, manifestRun: null };
}

function toJobRecord(row: JobRow): ExecutionJobRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    actorId: row.actor_id,
    inputHash: row.input_hash,
    inputJson: row.input_json,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    availableAt: row.available_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    resultJson: row.result_json,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}
