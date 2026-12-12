/** How often a server refreshes the heartbeat of each evaluation run it works on. */
export const EVAL_RUN_HEARTBEAT_MS = 15_000;

/**
 * How often a server reads whether each evaluation run it works on still
 * runs, so a cancel recorded on another server stops the run within about
 * this long rather than at the next heartbeat. A read, not a write, so it can
 * run far more often than the heartbeat.
 */
export const EVAL_RUN_CANCEL_CHECK_MS = 1_000;

/**
 * A running evaluation row whose heartbeat is older than this lost its
 * server: it is ended as interrupted by {@link reconcileInterruptedEvalRuns}. Several
 * heartbeats long, so a busy event loop does not fail a live run.
 */
export const EVAL_RUN_STALE_AFTER_MS = 4 * EVAL_RUN_HEARTBEAT_MS;

/**
 * Most evaluation runs one organization may have working at once: across
 * every server sharing the database when {@link BackgroundEvalRuns} is given
 * an {@link EvalRunCapacityStore}, else on this server.
 */
export const MAX_BACKGROUND_EVAL_RUNS_PER_ORGANIZATION = 8;

/** The error recorded on a run its server stopped working on, which ends `interrupted`. */
export const EVAL_RUN_STOPPED_ERROR = 'the server stopped before the run finished';

/** Abort reason of runs stopped by {@link BackgroundEvalRuns.stop}, as opposed to a cancel. */
const SHUTDOWN = Symbol('eval-runs-shutdown');

/** Raised when an organization already has as many runs working as it may. */
export class EvalRunCapacityError extends Error {
  constructor(readonly limit: number) {
    super(`at most ${limit} evaluation runs of an organization may run at once; wait for one to end`);
    this.name = 'EvalRunCapacityError';
  }
}

/** Raised when a run is started while the server is shutting down. */
export class EvalRunsStoppingError extends Error {
  constructor() {
    super('the server is shutting down; start the run again when it is back');
    this.name = 'EvalRunsStoppingError';
  }
}

/** Raised when the run named by a key is already working on this server. */
export class EvalRunAlreadyActiveError extends Error {
  constructor(readonly key: string) {
    super(`evaluation run ${key} is already running`);
    this.name = 'EvalRunAlreadyActiveError';
  }
}

/** Raised when a member who neither started an evaluation run nor is an admin tries to cancel it. */
export class EvalRunCancelForbiddenError extends Error {
  constructor(readonly runId: string) {
    super(`only the member who started evaluation run ${runId}, or an admin, may cancel it`);
    this.name = 'EvalRunCancelForbiddenError';
  }
}

/** Raised when a member who neither started an evaluation run nor is an admin tries to resume it. */
export class EvalRunResumeForbiddenError extends Error {
  constructor(readonly runId: string) {
    super(`only the member who started evaluation run ${runId}, or an admin, may resume it`);
    this.name = 'EvalRunResumeForbiddenError';
  }
}

/** Who asks to cancel or resume a run: the member, and whether they are an admin of its organization. */
export interface EvalRunCanceller {
  userId: string;
  admin: boolean;
}

/**
 * Whether `canceller` may cancel (or resume) a run `startedBy` started: they
 * started it, or they are an admin.
 */
export function mayCancel(canceller: EvalRunCanceller, startedBy: string | null): boolean {
  return canceller.admin || (startedBy !== null && startedBy === canceller.userId);
}

/** The reason recorded on a run a member cancelled. */
export function cancelReason(canceller: EvalRunCanceller): string {
  return `cancelled by ${canceller.userId}`;
}

/** One evaluation run to work on in the background. */
export interface BackgroundEvalRun<T> {
  /** Names the run on this server, so it can be cancelled; one run per key at a time. */
  key: string;
  organizationId: string;
  /**
   * Refreshes the heartbeat of the run's rows and reports whether they still
   * run. False means another server, or a person, ended them: the run stops.
   */
  heartbeat(): boolean;
  /**
   * Reads, without writing, whether the run's rows still run; checked every
   * {@link EVAL_RUN_CANCEL_CHECK_MS}, so a cancel recorded elsewhere stops
   * the run within about that long. Without it, only the heartbeat notices.
   */
  running?(): boolean;
  /**
   * The run's work. It records the run's end itself, and must stop when
   * `signal` aborts: on a cancel, when its rows ended elsewhere, or on
   * shutdown (see {@link stoppedByShutdown}).
   */
  work(signal: AbortSignal): Promise<T>;
}

interface ActiveRun {
  organizationId: string;
  controller: AbortController;
  heartbeat(): boolean;
  running: (() => boolean) | undefined;
  settled: Promise<void>;
}

/**
 * The evaluation runs of an organization recorded in the shared database;
 * satisfied by `EvalRunCapacityRepo`. Lets the per-organization cap hold
 * across every server that shares the database.
 */
export interface EvalRunCapacityStore {
  /**
   * How many evaluation runs of the organization are running with a
   * heartbeat at or after `staleBefore`. A release evaluation counts once,
   * however many datasets it runs.
   */
  countRunningInOrg(organizationId: string, staleBefore: string): number;
  /** Runs `work` in one write transaction that excludes every other server's, and returns its result. */
  atomically<T>(work: () => T): T;
}

/** How {@link BackgroundEvalRuns} paces heartbeats and caps an organization's runs. */
export interface BackgroundEvalRunsOptions {
  heartbeatMs?: number;
  /** How often each run's {@link BackgroundEvalRun.running} is read; {@link EVAL_RUN_CANCEL_CHECK_MS} by default. */
  cancelCheckMs?: number;
  maxPerOrganization?: number;
  /** A running row whose heartbeat is older than this is not counted toward the cap. */
  staleAfterMs?: number;
  /** Counts runs across servers; without it, only this server's runs are counted. */
  capacity?: EvalRunCapacityStore;
}

/** Whether `signal` was aborted because the server is stopping, rather than by a cancel. */
export function stoppedByShutdown(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === SHUTDOWN;
}

/**
 * The evaluation runs this server works on in the background, so none is
 * bound to the HTTP request that started it. Each run's rows are its
 * durable record: this keeps their heartbeat fresh while the run works, stops
 * a run whose rows another server or a person ended, and on shutdown stops
 * every run and waits for it to record its end. A run whose server died
 * without stopping is ended by {@link reconcileInterruptedEvalRuns}.
 */
export class BackgroundEvalRuns {
  private readonly active = new Map<string, ActiveRun>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private checkTimer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;
  private readonly heartbeatMs: number;
  private readonly cancelCheckMs: number;
  private readonly maxPerOrganization: number;
  private readonly staleAfterMs: number;
  private readonly capacity: EvalRunCapacityStore | undefined;

  constructor(options: BackgroundEvalRunsOptions = {}) {
    this.heartbeatMs = options.heartbeatMs ?? EVAL_RUN_HEARTBEAT_MS;
    this.cancelCheckMs = options.cancelCheckMs ?? EVAL_RUN_CANCEL_CHECK_MS;
    this.maxPerOrganization = options.maxPerOrganization ?? MAX_BACKGROUND_EVAL_RUNS_PER_ORGANIZATION;
    this.staleAfterMs = options.staleAfterMs ?? EVAL_RUN_STALE_AFTER_MS;
    this.capacity = options.capacity;
  }

  /**
   * Admits a run and records it with `record`, which returns the recorded
   * run (or null when the run could not be claimed). The server must not be
   * stopping, the key must be free and the organization below its cap. With
   * a capacity store the cap counts the organization's running rows on every
   * server, and the count and `record` are one transaction, so two servers
   * cannot both take the last place. A refused run records nothing. Call
   * {@link launch} right after, in the same turn.
   *
   * @throws EvalRunsStoppingError, EvalRunAlreadyActiveError or EvalRunCapacityError.
   */
  claim<T>(key: string, organizationId: string, record: () => T): T {
    this.checkLaunchable(key);
    const capacity = this.capacity;
    if (!capacity) {
      let running = 0;
      for (const run of this.active.values()) if (run.organizationId === organizationId) running++;
      if (running >= this.maxPerOrganization) throw new EvalRunCapacityError(this.maxPerOrganization);
      return record();
    }
    return capacity.atomically(() => {
      const staleBefore = new Date(Date.now() - this.staleAfterMs).toISOString();
      if (capacity.countRunningInOrg(organizationId, staleBefore) >= this.maxPerOrganization) {
        throw new EvalRunCapacityError(this.maxPerOrganization);
      }
      return record();
    });
  }

  /**
   * Starts the work of a run {@link claim} recorded in the background and
   * returns what it settles with.
   *
   * @throws EvalRunsStoppingError or EvalRunAlreadyActiveError.
   */
  launch<T>(run: BackgroundEvalRun<T>): Promise<T> {
    this.checkLaunchable(run.key);
    const controller = new AbortController();
    const result = Promise.resolve().then(() => run.work(controller.signal));
    const settled = result.then(() => undefined, () => undefined).finally(() => {
      this.active.delete(run.key);
      if (this.active.size === 0) this.stopBeating();
    });
    this.active.set(run.key, { organizationId: run.organizationId, controller, heartbeat: run.heartbeat, running: run.running?.bind(run), settled });
    this.startBeating();
    return result;
  }

  /** Stops the run working under `key` on this server, if one is. */
  abort(key: string): void {
    this.active.get(key)?.controller.abort();
  }

  /** Resolves once every run started so far has settled. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map((run) => run.settled));
  }

  /**
   * Refuses new runs, stops every working run with the shutdown reason, and
   * resolves once each has recorded its end. Call before the database closes.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const run of this.active.values()) run.controller.abort(SHUTDOWN);
    await this.idle();
    this.stopBeating();
  }

  private checkLaunchable(key: string): void {
    if (this.stopping) throw new EvalRunsStoppingError();
    if (this.active.has(key)) throw new EvalRunAlreadyActiveError(key);
  }

  private startBeating(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.beat(), this.heartbeatMs);
    this.timer.unref();
    this.checkTimer = setInterval(() => this.check(), this.cancelCheckMs);
    this.checkTimer.unref();
  }

  private stopBeating(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.timer = undefined;
    this.checkTimer = undefined;
  }

  /** Stops each run whose rows another server or a person ended, read between heartbeats. */
  private check(): void {
    for (const run of this.active.values()) {
      if (run.controller.signal.aborted || !run.running) continue;
      let running: boolean;
      try {
        running = run.running();
      } catch {
        // A failed read is retried on the next check; the heartbeat still guards the run.
        continue;
      }
      if (!running) run.controller.abort();
    }
  }

  private beat(): void {
    for (const run of this.active.values()) {
      if (run.controller.signal.aborted) continue;
      let alive: boolean;
      try {
        alive = run.heartbeat();
      } catch {
        // A failed write is retried on the next beat; the row only goes stale after several.
        continue;
      }
      if (!alive) run.controller.abort();
    }
  }
}

/** Running rows whose server stopped beating; satisfied by the suite and eval run repositories. */
export interface InterruptedRunStore {
  /** Ends as interrupted every running row whose heartbeat is older than `staleBefore`; returns how many. */
  failInterrupted(staleBefore: string, error: string): number;
}

/**
 * Ends as interrupted every evaluation run whose server stopped beating for
 * `staleAfterMs`, so a run a crash or restart cut short ends instead of
 * staying running. Runs live servers work on keep beating and are kept.
 *
 * @returns how many runs were ended.
 */
export function reconcileInterruptedEvalRuns(
  stores: readonly InterruptedRunStore[],
  staleAfterMs: number = EVAL_RUN_STALE_AFTER_MS,
  now: number = Date.now(),
): number {
  const staleBefore = new Date(now - staleAfterMs).toISOString();
  return stores.reduce((total, store) => total + store.failInterrupted(staleBefore, EVAL_RUN_STOPPED_ERROR), 0);
}
