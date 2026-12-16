import { ExecutionLeaseLostError, type ExecutionJob, type ExecutionJobKind, type ExecutionJobRepo, type ExecutionLease } from '../repos/execution-job.js';
import { safeErrorMessage } from '../observability/error-message.js';
import { ProviderError } from '../llm/provider-error.js';
import { isDatabaseBusy, retryWhileBusy, type BusyRetryOptions } from '../db/busy.js';
import type { AttemptSpend, CheckpointEntry, CheckpointPort, CheckpointSaveInput } from './execution-ports.js';

/**
 * Tuning for the durable execution worker: concurrency (global and per organization), poll and
 * lease timing, the per-attempt time limit, shutdown grace, maximum backoff and an injectable
 * random source for deterministic jitter.
 */
export interface ExecutionWorkerOptions {
  workerId: string;
  maxConcurrency: number;
  pollMs: number;
  /**
   * How long a claimed job stays this worker's without renewal. A worker
   * that dies stops renewing, so another takes its job within about this long.
   */
  leaseMs: number;
  /**
   * How often a running attempt renews its lease. At most half the lease,
   * so one failed renewal never lets another worker take a live job.
   * Defaults to a third of the lease.
   */
  heartbeatMs?: number;
  /** Maximum wall-clock time for one execution attempt. Defaults to ten leases. */
  maxExecutionMs?: number;
  /** Maximum time stop() waits for active handlers to drain. Defaults to 30 seconds. */
  shutdownTimeoutMs?: number;
  maxBackoffMs: number;
  maxConcurrencyPerOrganization?: number;
  /**
   * Most coordinator jobs (see {@link COORDINATOR_KINDS}) run at once, in
   * their own pool beside `maxConcurrency`. Defaults to `maxConcurrency`.
   */
  maxCoordinatorConcurrency?: number;
  /**
   * Most model tasks (see {@link TASK_KINDS}) run at once, in their own pool
   * beside `maxConcurrency`. Defaults to `maxConcurrency`.
   */
  maxTaskConcurrency?: number;
  /**
   * How often a running attempt checks, with one read, that it still holds
   * its job. A cancellation or takeover made by another process is noticed
   * within this interval instead of at the next lease renewal. Defaults to
   * one second, and never exceeds a third of the lease.
   */
  ownershipCheckMs?: number;
  random?: () => number;
  /**
   * Told when a poll of the queue fails (a database lock held past the busy
   * timeout, a full disk), or a lease renewal does; the worker retries.
   */
  logger?: { warn(data: Record<string, unknown>, message: string): void };
}

/** Default interval of the ownership check of a running attempt. */
const DEFAULT_OWNERSHIP_CHECK_MS = 1_000;

/**
 * Pacing of the write that ends an attempt (its result, failure, requeue or
 * pause) while the database is locked: about three seconds in all, waited
 * without blocking the event loop, so a short lock never drops a result.
 */
const END_OF_ATTEMPT_RETRY: BusyRetryOptions = { attempts: 6, delayMs: 100 };

/** Logged when the write that ends an attempt stays locked out after every retry. */
const END_OF_ATTEMPT_LOST = 'the end of a durable job attempt could not be written; the job runs again once its lease lapses';

/**
 * Kinds of job that spend their time waiting on jobs they queue themselves:
 * an architect run waits on the manifest run of each case it evaluates, and
 * an intent outcome on the manifest run of each of its attempts. They
 * run in a pool of their own, so coordinators can never hold every slot the
 * runs they wait on need, which would leave each waiting on the others.
 */
const COORDINATOR_KINDS: readonly ExecutionJobKind[] = ['architect', 'intent-outcome'];

/**
 * Kinds of job a person waits on from a page: one model task (a compile, a
 * curation) of a few model calls. They run in a pool of their own, so they
 * never queue behind the organization's long runs.
 */
const TASK_KINDS: readonly ExecutionJobKind[] = ['model-task'];

/** Every other kind of job: the runs that do the work. */
const WORKER_KINDS: readonly ExecutionJobKind[] = ['agent-specification', 'manifest-run', 'goal-evolution'];

/** Jobs running in one pool, in all and per organization. */
class JobPool {
  active = 0;
  private readonly byOrganization = new Map<string, number>();

  constructor(readonly limit: number, readonly organizationLimit: number) {}

  get full(): boolean {
    return this.active >= this.limit;
  }

  fullFor(organizationId: string): boolean {
    return (this.byOrganization.get(organizationId) ?? 0) >= this.organizationLimit;
  }

  add(organizationId: string): void {
    this.active++;
    this.byOrganization.set(organizationId, (this.byOrganization.get(organizationId) ?? 0) + 1);
  }

  remove(organizationId: string): void {
    this.active--;
    const remaining = (this.byOrganization.get(organizationId) ?? 1) - 1;
    if (remaining === 0) this.byOrganization.delete(organizationId);
    else this.byOrganization.set(organizationId, remaining);
  }
}

/** Longest wait between polls while the queue keeps failing to be read. */
const MAX_POLL_FAILURE_BACKOFF_MS = 10_000;

/**
 * Port the worker calls to run one claimed job. A thrown {@link ExecutionWorkError} decides whether
 * the attempt is retried.
 */
export interface ExecutionWorkHandler {
  run(job: ExecutionJob, context: ExecutionWorkContext): Promise<unknown>;
  /**
   * Kinds this handler cannot run yet; the worker leaves their jobs queued
   * rather than claiming and failing them. Read before every claim.
   */
  unavailableKinds?(): readonly ExecutionJobKind[];
  /**
   * Told that `job` ended timed out, inside the transition that ended it, so
   * what it records commits with that transition: once, by the attempt that
   * ended the job, never when a cancellation or another server ended it
   * first. `cause` is what the attempt threw, or what it returned when it
   * returned after its time ran out. Should it throw, the job still ends
   * timed out, without the record, and the failure is logged.
   */
  timedOut?(job: ExecutionJob, cause: unknown): void;
}

/** What a handler gets for one attempt: its cancellation signal, the job's checkpoint store, and where it reports its spend. */
export interface ExecutionWorkContext {
  signal: AbortSignal;
  checkpoint: CheckpointPort;
  /**
   * Keeps what the attempt has spent on its attempt record, so whoever waits
   * on the job can charge a run that stopped without a result what it spent
   * (see `ExecutionJobRepo.runSpend`). The worker always gives it. Once a
   * report cannot be written, the attempt's spend is never marked settled,
   * so a reader charges it as unknown rather than as what was last recorded.
   */
  reportSpend?: (spend: AttemptSpend) => void;
}

/** Longest provider-requested retry delay honoured; a hostile or broken `retry-after` cannot park a job indefinitely. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** Error metadata used by the worker to decide whether a failed attempt is retryable. */
export class ExecutionWorkError extends Error {
  /**
   * @param retryable whether a later attempt may succeed
   * @param timedOut whether the attempt ended by exhausting its time budget
   * @param retryAfterMs earliest delay the failing provider asked for before a retry
   * @param result what the attempt produced before it failed (a failed run's trace); stored as the
   *   job's result when the failure is final, so a caller still sees which nodes failed and why
   */
  constructor(
    message: string,
    readonly retryable = false,
    readonly timedOut = false,
    readonly retryAfterMs?: number,
    readonly result?: unknown,
  ) {
    super(message);
    this.name = 'ExecutionWorkError';
  }
}

/**
 * Thrown by a handler to stop its run for a person to decide on. The worker
 * pauses the job instead of failing or retrying it: the job keeps its
 * checkpoints, and resuming it continues from them.
 */
export class ExecutionPausedError extends Error {
  /** @param reason why the run stopped, shown to the person who decides */
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ExecutionPausedError';
  }
}

/**
 * Normalises a handler failure. A {@link ProviderError} carries its own
 * retry verdict (transient 429/5xx/network are retryable, 4xx/501/refusal are
 * not), so it is trusted over the generic non-retryable default.
 */
function toWorkError(error: unknown): ExecutionWorkError {
  if (error instanceof ExecutionWorkError) return error;
  if (error instanceof ProviderError) {
    return new ExecutionWorkError(safeErrorMessage(error), error.retryable, false, error.retryAfterMs);
  }
  return new ExecutionWorkError(safeErrorMessage(error));
}

/**
 * Durable polling worker. The database is the queue; memory only tracks active
 * handlers and cancellation controllers, so restarts cannot lose queued work.
 */
export class DurableExecutionWorker {
  private readonly controllers = new Map<string, AbortController>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failedPolls = 0;
  private stopping = false;
  private active = 0;
  private readonly workers: JobPool;
  private readonly coordinators: JobPool;
  private readonly tasks: JobPool;

  constructor(
    private readonly jobs: ExecutionJobRepo,
    private readonly handler: ExecutionWorkHandler,
    private readonly options: ExecutionWorkerOptions,
    private readonly checkpoints?: {
      list(executionId: string): CheckpointEntry[];
      save(input: CheckpointSaveInput, lease: ExecutionLease): unknown;
    },
  ) {
    if (!Number.isInteger(options.maxConcurrency) || options.maxConcurrency < 1) throw new Error('maxConcurrency must be positive');
    if (!Number.isInteger(options.pollMs) || options.pollMs < 1) throw new Error('pollMs must be positive');
    if (!Number.isInteger(options.leaseMs) || options.leaseMs < 1) throw new Error('leaseMs must be positive');
    if (options.heartbeatMs !== undefined &&
      (!Number.isInteger(options.heartbeatMs) || options.heartbeatMs < 1 || options.heartbeatMs * 2 > options.leaseMs)) {
      throw new Error('heartbeatMs must be a positive integer of at most half leaseMs');
    }
    const maxExecutionMs = options.maxExecutionMs ?? options.leaseMs * 10;
    if (!Number.isInteger(maxExecutionMs) || maxExecutionMs < options.leaseMs) throw new Error('maxExecutionMs must be at least leaseMs');
    if (options.shutdownTimeoutMs !== undefined && (!Number.isSafeInteger(options.shutdownTimeoutMs) || options.shutdownTimeoutMs < 1)) {
      throw new Error('shutdownTimeoutMs must be positive');
    }
    if (!Number.isSafeInteger(options.maxBackoffMs) || options.maxBackoffMs < 0) throw new Error('maxBackoffMs must be non-negative');
    if (options.ownershipCheckMs !== undefined && (!Number.isSafeInteger(options.ownershipCheckMs) || options.ownershipCheckMs < 1)) {
      throw new Error('ownershipCheckMs must be positive');
    }
    if (options.maxConcurrencyPerOrganization !== undefined &&
      (!Number.isInteger(options.maxConcurrencyPerOrganization) || options.maxConcurrencyPerOrganization < 1)) {
      throw new Error('maxConcurrencyPerOrganization must be positive');
    }
    if (options.maxCoordinatorConcurrency !== undefined &&
      (!Number.isInteger(options.maxCoordinatorConcurrency) || options.maxCoordinatorConcurrency < 1)) {
      throw new Error('maxCoordinatorConcurrency must be positive');
    }
    if (options.maxTaskConcurrency !== undefined &&
      (!Number.isInteger(options.maxTaskConcurrency) || options.maxTaskConcurrency < 1)) {
      throw new Error('maxTaskConcurrency must be positive');
    }
    const organizationLimit = options.maxConcurrencyPerOrganization ?? options.maxConcurrency;
    this.workers = new JobPool(options.maxConcurrency, organizationLimit);
    this.coordinators = new JobPool(options.maxCoordinatorConcurrency ?? options.maxConcurrency, organizationLimit);
    this.tasks = new JobPool(options.maxTaskConcurrency ?? options.maxConcurrency, organizationLimit);
  }

  start(): void {
    if (this.timer || this.stopping) return;
    this.stopping = false;
    this.pump();
  }

  /** Whether {@link stop} was called: the worker claims nothing more and hands running jobs back. */
  get isStopping(): boolean {
    return this.stopping;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const controller of this.controllers.values()) controller.abort();
    const deadline = Date.now() + (this.options.shutdownTimeoutMs ?? 30_000);
    while (this.active > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  /** Cancel the organization's job, keeping `cancelledBy` as who cancelled it, and stop its attempt here at once. */
  cancel(organizationId: string, jobId: string, cancelledBy?: string): ExecutionJob {
    const job = this.jobs.cancel(organizationId, jobId, cancelledBy);
    this.controllers.get(jobId)?.abort();
    return job;
  }

  /**
   * Claims what it can, then schedules the next poll. It is also called each
   * time a job finishes, so it first cancels the poll already scheduled: the
   * worker keeps exactly one pending poll however many jobs have run. A failed
   * poll is logged and retried with backoff instead of escaping as an
   * unhandled rejection, which would end the process.
   */
  private pump(): void {
    if (this.stopping) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    try {
      this.claimAvailableJobs();
      this.failedPolls = 0;
    } catch (error) {
      this.failedPolls += 1;
      this.options.logger?.warn({ err: error, failedPolls: this.failedPolls }, 'durable execution queue poll failed; retrying');
    }
    if (this.stopping) return;
    const delayMs = this.failedPolls === 0
      ? this.options.pollMs
      : Math.min(MAX_POLL_FAILURE_BACKOFF_MS, this.options.pollMs * 2 ** this.failedPolls);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, delayMs);
  }

  private claimAvailableJobs(): void {
    this.jobs.requeueExpired();
    const saturatedOrganizations = new Set<string>();
    while (!this.stopping) {
      const excludedKinds = new Set(this.handler.unavailableKinds?.() ?? []);
      if (this.workers.full) for (const kind of WORKER_KINDS) excludedKinds.add(kind);
      if (this.coordinators.full) for (const kind of COORDINATOR_KINDS) excludedKinds.add(kind);
      if (this.tasks.full) for (const kind of TASK_KINDS) excludedKinds.add(kind);
      if (this.workers.full && this.coordinators.full && this.tasks.full) break;
      const job = this.jobs.claimNext(this.options.workerId, this.options.leaseMs, [...saturatedOrganizations], [...excludedKinds]);
      if (!job) break;
      const pool = this.poolOf(job);
      if (pool.fullFor(job.organizationId)) {
        // Conservative: the organization is skipped for every pool until the next poll.
        saturatedOrganizations.add(job.organizationId);
        this.jobs.releaseClaim(job.organizationId, job.id, this.leaseOf(job), new Date(Date.now() + this.options.pollMs).toISOString());
        continue;
      }
      this.active++;
      pool.add(job.organizationId);
      void this.run(job).finally(() => {
        this.active--;
        pool.remove(job.organizationId);
        this.pump();
      });
    }
  }

  private poolOf(job: ExecutionJob): JobPool {
    if (COORDINATOR_KINDS.includes(job.kind)) return this.coordinators;
    return TASK_KINDS.includes(job.kind) ? this.tasks : this.workers;
  }

  private async run(job: ExecutionJob): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    const lease = this.leaseOf(job);
    const maxExecutionMs = this.options.maxExecutionMs ?? this.options.leaseMs * 10;
    const timeout = setTimeout(() => controller.abort(), maxExecutionMs);
    const heartbeatMs = this.heartbeatMs;
    // When the lease last reached the database: a renewal or check that cannot
    // be made (a locked database) is tried again on the next beat, and gives
    // the attempt up only once the lease may have lapsed and another worker
    // may hold the job.
    let renewedAt = Date.now();
    const lapseIfUnconfirmed = (error: unknown, message: string): void => {
      if (Date.now() - renewedAt < this.options.leaseMs) {
        this.options.logger?.warn({ err: error, jobId: job.id, busy: isDatabaseBusy(error) }, message);
        return;
      }
      controller.abort();
    };
    const heartbeat = setInterval(() => {
      if (this.stopping) return;
      try {
        if (this.jobs.renewLease(job.organizationId, job.id, lease, this.options.leaseMs)) renewedAt = Date.now();
        else controller.abort();
      } catch (error) {
        lapseIfUnconfirmed(error, 'durable job lease could not be renewed; retrying on the next heartbeat');
      }
    }, heartbeatMs);
    // Renewing is a write, so it runs rarely; this read runs often, so a
    // cancellation from another process stops the attempt (and its tool
    // calls) within about a second.
    const ownershipCheck = setInterval(() => {
      if (this.stopping || controller.signal.aborted) return;
      try {
        if (!this.jobs.holdsLease(job.organizationId, job.id, lease)) controller.abort();
      } catch (error) {
        lapseIfUnconfirmed(error, 'durable job ownership could not be checked; retrying');
      }
    }, Math.max(1, Math.min(this.options.ownershipCheckMs ?? DEFAULT_OWNERSHIP_CHECK_MS, heartbeatMs)));
    // Once a report is lost the attempt's record under-states it, so it is never marked settled.
    let spendLost = false;
    const reportSpend = (spend: AttemptSpend): void => {
      if (spendLost) return;
      try {
        this.jobs.reportAttemptSpend(job.id, lease.attempt, spend);
      } catch (error) {
        spendLost = true;
        this.options.logger?.warn({ err: error, jobId: job.id }, 'an attempt\'s spend could not be recorded; it will be charged as unknown');
      }
    };
    try {
      const result = await this.handler.run(job, {
        signal: controller.signal,
        checkpoint: {
          list: async (executionId) => this.checkpoints?.list(executionId) ?? [],
          save: async (input) => {
            try {
              return this.checkpoints?.save(input, lease);
            } catch (error) {
              // A superseded attempt stops at its next step instead of running on unfenced.
              if (error instanceof ExecutionLeaseLostError) controller.abort();
              throw error;
            }
          },
        },
        reportSpend,
      });
      if (controller.signal.aborted) {
        if (this.stopping) {
          await this.requeue(job, 'worker shutdown');
        } else {
          await this.safeTransition(job, 'timed-out', 'execution exceeded lease', undefined, result);
        }
        return;
      }
      await this.safeComplete(job, result);
    } catch (error) {
      if (error instanceof ExecutionPausedError) {
        await this.safePause(job, error.reason);
        return;
      }
      if (this.stopping) {
        await this.requeue(job, 'worker shutdown');
        return;
      }
      if (controller.signal.aborted) {
        await this.safeTransition(job, 'timed-out', 'execution exceeded maximum duration or lost its lease', undefined, error);
        return;
      }
      const workError = toWorkError(error);
      if (workError.timedOut) {
        await this.safeTransition(job, 'timed-out', safeErrorMessage(workError), workError.result, error);
      } else if (workError.retryable && job.attempts < job.maxAttempts) {
        await this.requeue(job, safeErrorMessage(workError), workError.retryAfterMs);
      } else {
        await this.safeTransition(job, 'failed', safeErrorMessage(workError), workError.result);
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      clearInterval(ownershipCheck);
      this.controllers.delete(job.id);
      if (!spendLost) this.settleSpend(job, lease);
    }
  }

  /**
   * Marks the attempt's spend settled: its handler returned, so it spends
   * nothing more and what it reported is final. Left unmarked, a reader
   * charges the attempt as unknown.
   */
  private settleSpend(job: ExecutionJob, lease: ExecutionLease): void {
    try {
      this.jobs.settleAttemptSpend(job.id, lease.attempt);
    } catch (error) {
      this.options.logger?.warn({ err: error, jobId: job.id }, 'an attempt\'s spend could not be marked settled; it will be charged as unknown');
    }
  }

  /** Interval at which a running attempt renews its lease. */
  private get heartbeatMs(): number {
    return this.options.heartbeatMs ?? Math.max(1, Math.floor(this.options.leaseMs / 3));
  }

  /** The fence of the attempt this worker claimed: its id and the claim's attempt number. */
  private leaseOf(job: ExecutionJob): ExecutionLease {
    return { owner: this.options.workerId, attempt: job.attempts };
  }

  /**
   * Makes the write that ends an attempt, retrying it while the database is
   * locked. Any other failure means a concurrent cancellation or lease
   * recovery owns the job now, so the attempt's write is dropped; so is one
   * still locked out after every retry, which leaves the job to its lease.
   */
  private async endAttempt(job: ExecutionJob, write: () => unknown): Promise<void> {
    try {
      await retryWhileBusy(write, END_OF_ATTEMPT_RETRY);
    } catch (error) {
      if (isDatabaseBusy(error)) {
        this.options.logger?.warn({ err: error, jobId: job.id }, END_OF_ATTEMPT_LOST);
      }
    }
  }

  private async safeComplete(job: ExecutionJob, result: unknown): Promise<void> {
    let resultJson: string;
    try {
      const serialized = JSON.stringify(result);
      if (serialized === undefined) throw new Error('execution result is not JSON-serializable');
      resultJson = serialized;
    } catch (error) {
      await this.safeTransition(job, 'failed', `execution result could not be persisted: ${safeErrorMessage(error)}`);
      return;
    }
    await this.endAttempt(job, () => this.jobs.transition(job.organizationId, job.id, 'running', 'completed', { resultJson, lease: this.leaseOf(job) }));
  }

  private async safePause(job: ExecutionJob, reason: string): Promise<void> {
    await this.endAttempt(job, () => this.jobs.pause(job.organizationId, job.id, this.leaseOf(job), reason));
  }

  /**
   * End the attempt's job failed or timed out, unless a cancellation or
   * lease recovery ended it first. A job that ends timed out is handed to
   * the handler's {@link ExecutionWorkHandler.timedOut} inside the same
   * transition, with `cause`.
   */
  private async safeTransition(job: ExecutionJob, state: 'failed' | 'timed-out', message: string, result?: unknown, cause?: unknown): Promise<void> {
    // A result that cannot be serialized is dropped; the error alone still ends the job.
    let resultJson: string | null = null;
    try {
      resultJson = result === undefined ? null : JSON.stringify(result) ?? null;
    } catch {
      resultJson = null;
    }
    const fields = { error: message, resultJson, lease: this.leaseOf(job) };
    const timedOut = state === 'timed-out' ? this.handler.timedOut?.bind(this.handler) : undefined;
    let recordFailure: { error: unknown } | undefined;
    const record = timedOut ? {
      afterTransition: (ended: ExecutionJob) => {
        try {
          timedOut(ended, cause);
        } catch (error) {
          recordFailure = { error };
          throw error;
        }
      },
    } : {};
    try {
      await retryWhileBusy(() => {
        recordFailure = undefined;
        return this.jobs.transition(job.organizationId, job.id, 'running', state, { ...fields, ...record });
      }, END_OF_ATTEMPT_RETRY);
      return;
    } catch (error) {
      // A concurrent cancellation or lease recovery owns the state now, unless the record failed and rolled the transition back.
      if (recordFailure === undefined) {
        if (isDatabaseBusy(error)) this.options.logger?.warn({ err: error, jobId: job.id }, END_OF_ATTEMPT_LOST);
        return;
      }
    }
    this.options.logger?.warn({ err: recordFailure.error, jobId: job.id }, 'a timed-out job could not be recorded; it ends timed out without the record');
    await this.endAttempt(job, () => this.jobs.transition(job.organizationId, job.id, 'running', state, fields));
  }

  private async requeue(job: ExecutionJob, message: string, retryAfterMs = 0): Promise<void> {
    const backoff = Math.min(this.options.maxBackoffMs, 100 * (2 ** Math.max(0, job.attempts - 1)));
    const jitter = Math.floor((this.options.random?.() ?? Math.random()) * Math.max(1, backoff / 2));
    const requested = Math.min(Math.max(0, retryAfterMs), MAX_RETRY_AFTER_MS);
    const delay = Math.max(backoff + jitter, requested);
    await this.endAttempt(job, () => this.jobs.transition(job.organizationId, job.id, 'running', 'queued', {
      lease: this.leaseOf(job),
      error: message,
      availableAt: new Date(Date.now() + delay).toISOString(),
    }));
  }
}
