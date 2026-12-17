import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertExecutionTransition, isTerminalExecutionState, type ExecutionState } from '@promptsheon/shared';
import { NotFoundError } from '@promptsheon/shared';
import { REVIEW_TOOL_CALLS_KEY } from '../application/execution-ports.js';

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
  /** The agent's memory for this run, oldest first; a revision carries what its last result missed. */
  memory?: string[];
  /** Most the run may spend on models; unlimited by the run itself when absent. */
  maxCostUsd?: number;
  /** The execution this run replays, with that execution's manifest, inputs and environment; absent for an ordinary run. */
  replayOf?: string;
  /**
   * The capability version the run executes, as known when it was submitted:
   * the picked release's version, or for a replay the original's. Absent when
   * none is known (a preview of a draft, a release without a version, a job
   * queued before runs carried it); its execution record then falls back to
   * a lookup by the manifest's hash.
   */
  capabilityVersionId?: string;
  /**
   * Set when the run was drawn into a canary's live-traffic sample at
   * submission: the canary it is evidence for, and whether the canary
   * (`canary`) or its stable release, for a request in the canary's segment
   * (`stable`), served it. Its outcome is scored once the run ends.
   */
  liveSample?: LiveSample;
}

/** A run sampled for a canary's live-traffic comparison; see {@link ManifestRun.liveSample}. */
export interface LiveSample {
  canaryReleaseId: string;
  arm: 'canary' | 'stable';
}

const ManifestRunSchema = z.strictObject({
  manifestHash: z.string().min(1),
  environment: z.string().min(1),
  releaseId: z.string().min(1).nullable(),
  preview: z.boolean(),
  traceId: z.string().min(1).nullable(),
  memory: z.array(z.string().max(20_000)).max(16).optional(),
  maxCostUsd: z.number().positive().finite().optional(),
  replayOf: z.string().min(1).optional(),
  capabilityVersionId: z.string().min(1).optional(),
  liveSample: z.strictObject({ canaryReleaseId: z.string().min(1), arm: z.enum(['canary', 'stable']) }).optional(),
});

/** How a goal-evolution job evolves its manifest: the content hash and the run's limits. */
export interface GoalEvolutionRun {
  manifestHash: string;
  maxIterations: number;
  cooldownMs: number;
  costBudget: number;
}

const GoalEvolutionRunSchema = z.strictObject({
  manifestHash: z.string().min(1),
  maxIterations: z.number().int().min(1),
  cooldownMs: z.number().int().min(0),
  costBudget: z.number().min(0),
});

/**
 * What an architect job runs: the intent to plan, build and evaluate, and
 * what its caller chose for a first build (null when they chose nothing).
 */
export interface ArchitectJobRun {
  intentId: string;
  projectId: string | null;
  capabilityName: string | null;
}

const ArchitectJobRunSchema = z.strictObject({
  intentId: z.string().min(1),
  projectId: z.string().min(1).nullable(),
  capabilityName: z.string().min(1).max(200).nullable(),
});

/**
 * What an intent-outcome job delivers: the intent, and the confirmed version
 * and build it was asked of, pinned when the outcome was queued so a later
 * confirmation or build never changes what a queued outcome runs. The task's
 * inputs are the job's input.
 */
export interface IntentOutcomeJobRun {
  intentId: string;
  intentSeq: number;
  buildId: string;
  manifestHash: string;
}

const IntentOutcomeJobRunSchema = z.strictObject({
  intentId: z.string().min(1),
  intentSeq: z.number().int().min(1),
  buildId: z.string().min(1),
  manifestHash: z.string().min(1),
});

/**
 * The model tasks a model-task job runs: curating a document into draft
 * knowledge, compiling or decompiling a manifest's system prompt, and a
 * playground completion or parameter sweep.
 */
export const MODEL_TASKS = ['knowledge-curation', 'compile', 'decompile', 'playground-complete', 'playground-sweep'] as const;

/** One of {@link MODEL_TASKS}. */
export type ModelTaskName = typeof MODEL_TASKS[number];

/**
 * What a model-task job runs: the task's name. Its request is the job's
 * input; a caller's own endpoint key, and an endpoint URL carrying a query,
 * are kept sealed in it at {@link MODEL_TASK_SEALED_PATHS} only until the job
 * ends.
 */
export interface ModelTaskRun {
  task: ModelTaskName;
}

/**
 * Where a model task's input keeps a caller's sealed secrets (a playground
 * run's stored target): its endpoint key, and its whole endpoint URL when
 * that carries a query or fragment. They are erased once the job ends, so
 * they outlive the run only as long as a restart could still need them.
 */
export const MODEL_TASK_SEALED_PATHS = ['$.target.sealedApiKey', '$.target.sealedBaseUrl'] as const;

/** JSON path of a node checkpoint's sealed tool calls; see {@link ExecutionJobRepo.eraseEndedRunToolCalls}. */
const TOOL_CALLS_PATH = `$.${REVIEW_TOOL_CALLS_KEY}`;

/** Where a model task's input keeps the plain-text origin and path of a caller's endpoint. */
const MODEL_TASK_BASE_URL_PATH = '$.target.baseUrl';

/**
 * Sets an ended model task's `input_json` to itself without
 * {@link MODEL_TASK_SEALED_PATHS}, its endpoint cut before any `?` or `#`
 * (a job stored before endpoint URLs were sealed kept its query in plain
 * text). Bound to {@link SCRUB_MODEL_TASK_INPUT_PARAMS}.
 * `migrations/121_erase_ended_model_task_secrets` applies the same
 * expression to the jobs that had ended before it.
 */
const SCRUB_MODEL_TASK_INPUT_SET = `input_json = CASE WHEN json_type(input_json, ?) = 'text'
    THEN json_set(json_remove(input_json, ?, ?), ?, substr(json_extract(input_json, ?), 1, instr(replace(json_extract(input_json, ?), '#', '?') || '?', '?') - 1))
    ELSE json_remove(input_json, ?, ?)
  END`;

/** Holds for a job input that {@link SCRUB_MODEL_TASK_INPUT_SET} would change. Bound to {@link SCRUB_MODEL_TASK_INPUT_PARAMS}. */
const MODEL_TASK_INPUT_HAS_SECRET = `(json_type(input_json, ?) IS NOT NULL OR json_type(input_json, ?) IS NOT NULL
    OR (json_type(input_json, ?) = 'text' AND json_extract(input_json, ?) GLOB '*[?#]*'))`;

/** The parameters of {@link SCRUB_MODEL_TASK_INPUT_SET} and of {@link MODEL_TASK_INPUT_HAS_SECRET}. */
const SCRUB_MODEL_TASK_INPUT_PARAMS = {
  set: [MODEL_TASK_BASE_URL_PATH, ...MODEL_TASK_SEALED_PATHS, MODEL_TASK_BASE_URL_PATH, MODEL_TASK_BASE_URL_PATH, MODEL_TASK_BASE_URL_PATH, ...MODEL_TASK_SEALED_PATHS],
  where: [...MODEL_TASK_SEALED_PATHS, MODEL_TASK_BASE_URL_PATH, MODEL_TASK_BASE_URL_PATH],
} as const;

const ModelTaskRunSchema = z.strictObject({ task: z.enum(MODEL_TASKS) });

/** Every kind of durable execution job. */
export type ExecutionJobKind = ExecutionJob['kind'];

/**
 * A durable execution job: a published agent specification in a workspace
 * (`agent-specification`), a manifest DAG of the organization
 * (`manifest-run`), an evolution of one of its manifests
 * (`goal-evolution`), an architect run of one of its intents
 * (`architect`), one outcome of one of its intents (`intent-outcome`), or
 * one model task asked of it (`model-task`).
 */
export type ExecutionJob = ExecutionJobRecord & (
  | { kind: 'agent-specification'; workspaceId: string; agentHash: string; manifestRun: null; goalEvolution: null; architect: null; intentOutcome: null; modelTask: null }
  | { kind: 'manifest-run'; workspaceId: null; agentHash: null; manifestRun: ManifestRun; goalEvolution: null; architect: null; intentOutcome: null; modelTask: null }
  | { kind: 'goal-evolution'; workspaceId: null; agentHash: null; manifestRun: null; goalEvolution: GoalEvolutionRun; architect: null; intentOutcome: null; modelTask: null }
  | { kind: 'architect'; workspaceId: null; agentHash: null; manifestRun: null; goalEvolution: null; architect: ArchitectJobRun; intentOutcome: null; modelTask: null }
  | { kind: 'intent-outcome'; workspaceId: null; agentHash: null; manifestRun: null; goalEvolution: null; architect: null; intentOutcome: IntentOutcomeJobRun; modelTask: null }
  | { kind: 'model-task'; workspaceId: null; agentHash: null; manifestRun: null; goalEvolution: null; architect: null; intentOutcome: null; modelTask: ModelTaskRun }
);

/** An agent-specification job. */
export type AgentSpecificationJob = Extract<ExecutionJob, { kind: 'agent-specification' }>;

/** A manifest-run job. */
export type ManifestRunJob = Extract<ExecutionJob, { kind: 'manifest-run' }>;

/** A goal-evolution job. */
export type GoalEvolutionJob = Extract<ExecutionJob, { kind: 'goal-evolution' }>;

/** An architect job. */
export type ArchitectJob = Extract<ExecutionJob, { kind: 'architect' }>;

/** An intent-outcome job. */
export type IntentOutcomeJob = Extract<ExecutionJob, { kind: 'intent-outcome' }>;

/** A model-task job. */
export type ModelTaskJob = Extract<ExecutionJob, { kind: 'model-task' }>;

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
export type ExecutionAttemptOutcome = 'completed' | 'failed' | 'timed-out' | 'retried' | 'cancelled' | 'lease-expired' | 'paused';

/** One claimed attempt of a job: the worker that ran it, when, and how it ended (null while running). */
export interface ExecutionAttempt {
  attempt: number;
  workerId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: ExecutionAttemptOutcome | null;
  error: string | null;
}

/**
 * What a run has spent across its attempts, as {@link ExecutionJobRepo.runSpend}
 * reads it: each attempt's settled spend plus the reservations of its calls
 * still in flight, so it never under-states what the run can have been billed.
 */
export interface RunSpend {
  spentUsd: number;
  /**
   * Whether the run can spend no more: it ended or paused, and every attempt
   * either returned (so what it reported is final) or lost its lease (so the
   * reservations it last reported stand for what it had in flight). False
   * while an attempt still winds down after a cancel, and for an attempt whose
   * spend could not be recorded.
   */
  settled: boolean;
}

/** The attempt outcome a job transition out of `running` records. */
const ATTEMPT_OUTCOME_OF: Partial<Record<ExecutionState, ExecutionAttemptOutcome>> = {
  completed: 'completed',
  failed: 'failed',
  'timed-out': 'timed-out',
  queued: 'retried',
  cancelled: 'cancelled',
  paused: 'paused',
};

/** Raised when an unfinished job of the organization already holds the exclusive key a new job asked for. */
export class ExclusiveJobConflictError extends Error {
  readonly statusCode = 409;

  constructor(readonly exclusiveKey: string) {
    super(`a job holding ${exclusiveKey} is already queued or running`);
    this.name = 'ExclusiveJobConflictError';
  }
}

/** Job counts per state and the age of the oldest queued job. */
export interface ExecutionQueueMetrics {
  queued: number;
  running: number;
  paused: number;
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
  kind: ExecutionJobKind;
  workspace_id: string | null;
  agent_hash: string | null;
  manifest_run_json: string | null;
  goal_evolution_json: string | null;
  architect_json: string | null;
  intent_outcome_json: string | null;
  model_task_json: string | null;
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
   * @throws ExclusiveJobConflictError when an unfinished job holds `exclusiveKey`.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   */
  enqueue(input: (
    | { workspaceId: string; agentHash: string; manifestRun?: undefined; goalEvolution?: undefined; architect?: undefined; intentOutcome?: undefined; modelTask?: undefined }
    | { manifestRun: ManifestRun; workspaceId?: undefined; agentHash?: undefined; goalEvolution?: undefined; architect?: undefined; intentOutcome?: undefined; modelTask?: undefined }
    | { goalEvolution: GoalEvolutionRun; workspaceId?: undefined; agentHash?: undefined; manifestRun?: undefined; architect?: undefined; intentOutcome?: undefined; modelTask?: undefined }
    | { architect: ArchitectJobRun; workspaceId?: undefined; agentHash?: undefined; manifestRun?: undefined; goalEvolution?: undefined; intentOutcome?: undefined; modelTask?: undefined }
    | { intentOutcome: IntentOutcomeJobRun; workspaceId?: undefined; agentHash?: undefined; manifestRun?: undefined; goalEvolution?: undefined; architect?: undefined; modelTask?: undefined }
    | { modelTask: ModelTaskRun; workspaceId?: undefined; agentHash?: undefined; manifestRun?: undefined; goalEvolution?: undefined; architect?: undefined; intentOutcome?: undefined }
  ) & {
    /**
     * Work that must not run twice at once: while a queued or running job of
     * the organization holds this key, enqueueing another throws
     * {@link ExclusiveJobConflictError}.
     */
    exclusiveKey?: string;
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
      const goalEvolutionJson = input.goalEvolution ? JSON.stringify(GoalEvolutionRunSchema.parse(input.goalEvolution)) : null;
      const architectJson = input.architect ? JSON.stringify(ArchitectJobRunSchema.parse(input.architect)) : null;
      const intentOutcomeJson = input.intentOutcome ? JSON.stringify(IntentOutcomeJobRunSchema.parse(input.intentOutcome)) : null;
      const modelTaskJson = input.modelTask ? JSON.stringify(ModelTaskRunSchema.parse(input.modelTask)) : null;
      if (existing) {
        const sameTarget = existing.agent_hash === (input.agentHash ?? null)
          && existing.manifest_run_json === manifestRunJson
          && existing.goal_evolution_json === goalEvolutionJson
          && existing.architect_json === architectJson
          && existing.intent_outcome_json === intentOutcomeJson
          && existing.model_task_json === modelTaskJson;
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
      const kind: ExecutionJobKind = manifestRunJson ? 'manifest-run'
        : goalEvolutionJson ? 'goal-evolution'
          : architectJson ? 'architect'
            : intentOutcomeJson ? 'intent-outcome'
              : modelTaskJson ? 'model-task' : 'agent-specification';
      try {
        this.db.prepare(`
          INSERT INTO execution_jobs
            (id, organization_id, actor_id, kind, workspace_id, agent_hash, manifest_run_json, goal_evolution_json, architect_json, intent_outcome_json,
             model_task_json, exclusive_key, input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)
        `).run(id, input.organizationId, input.actorId ?? null, kind,
          input.workspaceId ?? null, input.agentHash ?? null, manifestRunJson, goalEvolutionJson, architectJson, intentOutcomeJson, modelTaskJson, input.exclusiveKey ?? null,
          input.inputHash, input.inputJson, input.idempotencyKey, input.maxAttempts ?? 3, now, now);
      } catch (error) {
        if (input.exclusiveKey !== undefined && isExclusiveKeyViolation(error)) throw new ExclusiveJobConflictError(input.exclusiveKey);
        throw error;
      }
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

  /**
   * The organization's newest job that was enqueued holding `exclusiveKey`,
   * in whatever state it is now, or null when none was.
   */
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null {
    const row = this.db.prepare(`
      SELECT * FROM execution_jobs INDEXED BY idx_execution_jobs_exclusive_latest
      WHERE organization_id = ? AND exclusive_key = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(organizationId, exclusiveKey) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  /**
   * The newest manifest run of `manifestHash` that `actorId` started in the
   * organization, in whatever state it is now, or null. Replays are not
   * counted: they belong to the execution they replay.
   */
  findLatestManifestRunOfActor(organizationId: string, actorId: string, manifestHash: string): ManifestRunJob | null {
    const row = this.db.prepare(`
      SELECT * FROM execution_jobs INDEXED BY idx_execution_jobs_actor
      WHERE organization_id = ? AND actor_id = ? AND kind = 'manifest-run'
        AND json_extract(manifest_run_json, '$.manifestHash') = ?
        AND json_extract(manifest_run_json, '$.replayOf') IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(organizationId, actorId, manifestHash) as JobRow | undefined;
    const job = row ? toJob(row) : null;
    return job?.kind === 'manifest-run' ? job : null;
  }

  /**
   * The newest model task among `tasks` that `actorId` asked of the
   * organization, in whatever state it is now, or null.
   */
  findLatestModelTaskOfActor(organizationId: string, actorId: string, tasks: readonly ModelTaskName[]): ModelTaskJob | null {
    if (tasks.length === 0) return null;
    const row = this.db.prepare(`
      SELECT * FROM execution_jobs INDEXED BY idx_execution_jobs_actor
      WHERE organization_id = ? AND actor_id = ? AND kind = 'model-task'
        AND json_extract(model_task_json, '$.task') IN (${tasks.map(() => '?').join(', ')})
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(organizationId, actorId, ...tasks) as JobRow | undefined;
    const job = row ? toJob(row) : null;
    return job?.kind === 'model-task' ? job : null;
  }

  /**
   * The organization's paused jobs, most recently paused first, each with
   * when its attempt paused. At most `limit` are returned.
   */
  listPausedInOrg(organizationId: string, limit: number): Array<{ job: ExecutionJob; pausedAt: string | null }> {
    const rows = this.db.prepare(`
      SELECT j.*, (SELECT MAX(a.ended_at) FROM execution_attempts a WHERE a.job_id = j.id AND a.outcome = 'paused') AS paused_at
      FROM execution_jobs j
      WHERE j.organization_id = ? AND j.state = 'paused'
      ORDER BY paused_at DESC, j.id
      LIMIT ?
    `).all(organizationId, limit) as Array<JobRow & { paused_at: string | null }>;
    return rows.map((row) => ({ job: toJob(row), pausedAt: row.paused_at }));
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
      paused: counts.get('paused') ?? 0,
      completed: counts.get('completed') ?? 0,
      failed: counts.get('failed') ?? 0,
      cancelled: counts.get('cancelled') ?? 0,
      timedOut: counts.get('timed-out') ?? 0,
      partiallyCompleted: counts.get('partially-completed') ?? 0,
      oldestQueuedAt: oldest.created_at,
    };
  }

  /**
   * Claim the oldest job that is due, or whose lease expired, for `workerId`.
   * Jobs enqueued within one millisecond share `created_at` and have random
   * ids, so "oldest" breaks ties on enqueue order (`rowid`): claims are FIFO.
   * Jobs of `excludedOrganizations` and of `excludedKinds` are left for later.
   */
  claimNext(
    workerId: string,
    leaseMs: number,
    excludedOrganizations: readonly string[] = [],
    excludedKinds: readonly ExecutionJobKind[] = [],
  ): ExecutionJob | null {
    const now = new Date();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    return this.db.transaction(() => {
      const exclusion = (excludedOrganizations.length > 0
        ? ` AND organization_id NOT IN (${excludedOrganizations.map(() => '?').join(', ')})`
        : '') + (excludedKinds.length > 0
        ? ` AND kind NOT IN (${excludedKinds.map(() => '?').join(', ')})`
        : '');
      const excluded = [...excludedOrganizations, ...excludedKinds];
      // Two index-ordered lookups instead of one OR: SQLite serves an OR by
      // collecting every matching row and sorting, which made each claim cost
      // grow with queue depth. Each branch reads its oldest row from
      // idx_execution_jobs_state_created; the older of the two is claimed.
      // Left to itself the planner prefers the (state, available_at) index and sorts every available job.
      // An index entry ends in its rowid, so ordering on rowid after created_at needs no sort.
      const queued = this.db.prepare(`
        SELECT rowid AS enqueue_order, * FROM execution_jobs INDEXED BY idx_execution_jobs_state_created
        WHERE state = 'queued' AND available_at <= ?${exclusion}
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1
      `).get(nowIso, ...excluded) as ClaimCandidateRow | undefined;
      const expired = this.db.prepare(`
        SELECT rowid AS enqueue_order, * FROM execution_jobs
        WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?${exclusion}
        ORDER BY created_at ASC, rowid ASC
        LIMIT 1
      `).get(nowIso, ...excluded) as ClaimCandidateRow | undefined;
      const row = queued && expired ? (enqueuedBefore(expired, queued) ? expired : queued) : queued ?? expired;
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
    /**
     * Run inside the transition's database transaction once it applied, with
     * the job as it now stands: what it writes commits with the transition, or
     * not at all. Whatever it throws rolls the transition back.
     */
    afterTransition?: (job: ExecutionJob) => void;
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
      if (isTerminalExecutionState(to)) {
        this.eraseEndedModelTaskKey(organizationId, id);
        this.eraseEndedRunToolCalls(organizationId, id);
      }
      const job = this.get(organizationId, id);
      fields.afterTransition?.(job);
      return job;
    })();
  }

  /**
   * Erase the caller's sealed endpoint key and URL ({@link MODEL_TASK_SEALED_PATHS})
   * from the input of the organization's model-task job once the job has
   * ended, keeping the rest of its input (provider, model, the endpoint's
   * origin and path) to show it; an endpoint stored with its query in plain
   * text loses the query too. A job that may still run keeps its secrets, so
   * a run after a restart can reach the caller's endpoint. The job's input
   * hash is left as it was. Every transition to an ended state calls this; it
   * returns whether anything was erased.
   */
  eraseEndedModelTaskKey(organizationId: string, id: string): boolean {
    return this.db.prepare(`
      UPDATE execution_jobs SET ${SCRUB_MODEL_TASK_INPUT_SET}
      WHERE organization_id = ? AND id = ? AND kind = 'model-task' AND state NOT IN ('queued', 'running', 'paused')
        AND ${MODEL_TASK_INPUT_HAS_SECRET}
    `).run(...SCRUB_MODEL_TASK_INPUT_PARAMS.set, organizationId, id, ...SCRUB_MODEL_TASK_INPUT_PARAMS.where).changes === 1;
  }

  /**
   * Erase the sealed tool calls (arguments and results) that the
   * organization's job keeps in its node checkpoints under
   * {@link REVIEW_TOOL_CALLS_KEY} for a resumed review, once the job is in a
   * terminal state: no resume can review them any more. A job that may still
   * run or resume (including one partially completed) keeps them. Every transition to an ended state calls this; it
   * returns how many checkpoints lost their tool calls.
   */
  eraseEndedRunToolCalls(organizationId: string, id: string): number {
    return this.db.prepare(`
      UPDATE execution_checkpoints SET metadata = json_remove(metadata, ?)
      WHERE execution_id = ? AND json_type(metadata, ?) IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM execution_jobs
          WHERE organization_id = ? AND id = ? AND state IN ('completed', 'failed', 'cancelled', 'timed-out')
        )
    `).run(TOOL_CALLS_PATH, id, TOOL_CALLS_PATH, organizationId, id).changes;
  }

  /**
   * Hands a claimed job back to the queue without counting the attempt. A
   * job handed back from its first claim never ran, so it loses the start
   * time that claim gave it; otherwise its start time would report a run
   * that did not happen and queue wait would read as zero.
   */
  releaseClaim(organizationId: string, id: string, lease: ExecutionLease, availableAt: string): ExecutionJob {
    const result = this.db.prepare(`
      UPDATE execution_jobs
      SET state = 'queued', attempts = MAX(0, attempts - 1), available_at = ?, lease_owner = NULL, lease_expires_at = NULL,
          started_at = CASE WHEN attempts <= 1 THEN NULL ELSE started_at END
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

  /**
   * Keep what attempt `attempt` of the job has spent so far (see
   * {@link RunSpend}). Each attempt writes only its own record, so a
   * superseded attempt still winding down keeps its own spend counted. A
   * record already marked settled is left as it is.
   */
  reportAttemptSpend(jobId: string, attempt: number, spend: { spentUsd: number; inFlightUsd: number }): void {
    this.db.prepare(`
      UPDATE execution_attempts SET spent_usd = ?, in_flight_usd = ?
      WHERE job_id = ? AND attempt = ? AND spend_settled = 0
    `).run(Math.max(0, spend.spentUsd), Math.max(0, spend.inFlightUsd), jobId, attempt);
  }

  /** Mark attempt `attempt`'s spend final: its handler returned, so it spends nothing more. */
  settleAttemptSpend(jobId: string, attempt: number): void {
    this.db.prepare('UPDATE execution_attempts SET spend_settled = 1 WHERE job_id = ? AND attempt = ?').run(jobId, attempt);
  }

  /** What the organization's job has spent across its attempts, or null when it has no such job. */
  runSpend(organizationId: string, id: string): RunSpend | null {
    const job = this.db.prepare('SELECT state FROM execution_jobs WHERE organization_id = ? AND id = ?').get(organizationId, id) as { state: ExecutionState } | undefined;
    if (!job) return null;
    const attempts = this.db.prepare(`
      SELECT COALESCE(SUM(spent_usd + in_flight_usd), 0) AS spent,
             COALESCE(SUM(CASE WHEN spend_settled = 1 OR outcome = 'lease-expired' THEN 0 ELSE 1 END), 0) AS unsettled
      FROM execution_attempts WHERE job_id = ?
    `).get(id) as { spent: number; unsettled: number };
    const stopped = isTerminalExecutionState(job.state) || job.state === 'paused';
    return { spentUsd: attempts.spent, settled: stopped && attempts.unsettled === 0 };
  }

  /** Who cancelled the organization's job, or null when no one did or the cancel did not say. */
  cancelledBy(organizationId: string, id: string): string | null {
    const row = this.db.prepare('SELECT cancelled_by FROM execution_jobs WHERE organization_id = ? AND id = ?').get(organizationId, id) as { cancelled_by: string | null } | undefined;
    return row?.cancelled_by ?? null;
  }

  /**
   * Stops the running attempt fenced by `lease` and holds the job for a
   * person: it keeps its checkpoints and tool journal, and `reason` says why.
   */
  pause(organizationId: string, id: string, lease: ExecutionLease, reason: string): ExecutionJob {
    return this.transition(organizationId, id, 'running', 'paused', { error: reason, lease });
  }

  /** Puts a paused job back in the queue, due now; it continues from its checkpoints. */
  resume(organizationId: string, id: string): ExecutionJob {
    return this.transition(organizationId, id, 'paused', 'queued', { availableAt: new Date().toISOString() });
  }

  /**
   * Cancel a job that has not ended, keeping who cancelled it when `cancelledBy`
   * is given; one already ended is returned as it is.
   */
  cancel(organizationId: string, id: string, cancelledBy?: string): ExecutionJob {
    const current = this.get(organizationId, id);
    if (isTerminalExecutionState(current.state)) return current;
    return this.transition(organizationId, id, current.state, 'cancelled', cancelledBy === undefined ? {} : {
      afterTransition: () => {
        this.db.prepare('UPDATE execution_jobs SET cancelled_by = ? WHERE id = ?').run(cancelledBy, id);
      },
    });
  }

  /**
   * Requeue every running job whose lease expired by `now` and that has
   * attempts left; fail the rest, erasing a failed model task's sealed
   * secrets with {@link eraseEndedModelTaskKey} and a failed run's sealed
   * tool calls with {@link eraseEndedRunToolCalls}. Returns how many were requeued.
   */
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
      const failed = this.db.prepare(`
        UPDATE execution_jobs
        SET state = 'failed', completed_at = ?, lease_owner = NULL, lease_expires_at = NULL, error = 'worker lease expired after maximum attempts'
        WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts >= max_attempts
        RETURNING organization_id, id, kind
      `).all(now.toISOString(), now.toISOString()) as Array<{ organization_id: string; id: string; kind: string }>;
      for (const job of failed) {
        if (job.kind === 'model-task') this.eraseEndedModelTaskKey(job.organization_id, job.id);
        this.eraseEndedRunToolCalls(job.organization_id, job.id);
      }
      return requeued;
    })();
  }
}

/** A job row read by a claim, with its enqueue order: the job's `rowid`. */
interface ClaimCandidateRow extends JobRow {
  enqueue_order: number;
}

/** Whether `a` was enqueued before `b`: an earlier `created_at`, or the same one and an earlier insert. */
function enqueuedBefore(a: ClaimCandidateRow, b: ClaimCandidateRow): boolean {
  return a.created_at < b.created_at || (a.created_at === b.created_at && a.enqueue_order < b.enqueue_order);
}

function toJob(row: JobRow): ExecutionJob {
  const record = toJobRecord(row);
  // The table's CHECK guarantees each kind's JSON is present; the schemas guard its shape.
  if (row.kind === 'manifest-run') {
    const manifestRun = ManifestRunSchema.parse(JSON.parse(row.manifest_run_json ?? 'null'));
    return { ...record, kind: 'manifest-run', workspaceId: null, agentHash: null, manifestRun, goalEvolution: null, architect: null, intentOutcome: null, modelTask: null };
  }
  if (row.kind === 'goal-evolution') {
    const goalEvolution = GoalEvolutionRunSchema.parse(JSON.parse(row.goal_evolution_json ?? 'null'));
    return { ...record, kind: 'goal-evolution', workspaceId: null, agentHash: null, manifestRun: null, goalEvolution, architect: null, intentOutcome: null, modelTask: null };
  }
  if (row.kind === 'architect') {
    const architect = ArchitectJobRunSchema.parse(JSON.parse(row.architect_json ?? 'null'));
    return { ...record, kind: 'architect', workspaceId: null, agentHash: null, manifestRun: null, goalEvolution: null, architect, intentOutcome: null, modelTask: null };
  }
  if (row.kind === 'intent-outcome') {
    const intentOutcome = IntentOutcomeJobRunSchema.parse(JSON.parse(row.intent_outcome_json ?? 'null'));
    return { ...record, kind: 'intent-outcome', workspaceId: null, agentHash: null, manifestRun: null, goalEvolution: null, architect: null, intentOutcome, modelTask: null };
  }
  if (row.kind === 'model-task') {
    const modelTask = ModelTaskRunSchema.parse(JSON.parse(row.model_task_json ?? 'null'));
    return { ...record, kind: 'model-task', workspaceId: null, agentHash: null, manifestRun: null, goalEvolution: null, architect: null, intentOutcome: null, modelTask };
  }
  if (row.workspace_id === null || row.agent_hash === null) {
    throw new Error(`execution job ${row.id} has no agent specification target`);
  }
  return {
    ...record,
    kind: 'agent-specification',
    workspaceId: row.workspace_id,
    agentHash: row.agent_hash,
    manifestRun: null,
    goalEvolution: null,
    architect: null,
    intentOutcome: null,
    modelTask: null,
  };
}

/** Whether `error` is SQLite refusing a second unfinished job with the same exclusive key. */
function isExclusiveKeyViolation(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'SQLITE_CONSTRAINT_UNIQUE'
    && error.message.includes('execution_jobs.exclusive_key');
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
