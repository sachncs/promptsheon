/** How often a server refreshes the heartbeat of each evaluation run it works on. */
export const EVAL_RUN_HEARTBEAT_MS = 15_000;

/**
 * A running evaluation row whose heartbeat is older than this lost its
 * server: it is ended as interrupted by {@link reconcileInterruptedEvalRuns}. Several
 * heartbeats long, so a busy event loop does not fail a live run.
 */
export const EVAL_RUN_STALE_AFTER_MS = 4 * EVAL_RUN_HEARTBEAT_MS;

/** Most evaluation runs one organization may have working on one server at once. */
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

/** Who asks to cancel a run: the member, and whether they are an admin of its organization. */
export interface EvalRunCanceller {
  userId: string;
  admin: boolean;
}

/** Whether `canceller` may cancel a run `startedBy` started: they started it, or they are an admin. */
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
  settled: Promise<void>;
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
  private stopping = false;

  constructor(private readonly options: { heartbeatMs: number; maxPerOrganization: number } = {
    heartbeatMs: EVAL_RUN_HEARTBEAT_MS,
    maxPerOrganization: MAX_BACKGROUND_EVAL_RUNS_PER_ORGANIZATION,
  }) {}

  /**
   * Checks the run may start: the server is not stopping, its key is free
   * and its organization is below its limit. Call before recording the run,
   * so a refused run leaves no row behind.
   *
   * @throws EvalRunsStoppingError, EvalRunAlreadyActiveError or EvalRunCapacityError.
   */
  admit(key: string, organizationId: string): void {
    if (this.stopping) throw new EvalRunsStoppingError();
    if (this.active.has(key)) throw new EvalRunAlreadyActiveError(key);
    let running = 0;
    for (const run of this.active.values()) if (run.organizationId === organizationId) running++;
    if (running >= this.options.maxPerOrganization) throw new EvalRunCapacityError(this.options.maxPerOrganization);
  }

  /**
   * Starts the run's work in the background and returns what it settles
   * with. Admission is checked again here, so a run that was admitted and
   * then lost the race is refused before any work.
   *
   * @throws as {@link admit}.
   */
  launch<T>(run: BackgroundEvalRun<T>): Promise<T> {
    this.admit(run.key, run.organizationId);
    const controller = new AbortController();
    const result = Promise.resolve().then(() => run.work(controller.signal));
    const settled = result.then(() => undefined, () => undefined).finally(() => {
      this.active.delete(run.key);
      if (this.active.size === 0) this.stopBeating();
    });
    this.active.set(run.key, { organizationId: run.organizationId, controller, heartbeat: run.heartbeat, settled });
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

  private startBeating(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.beat(), this.options.heartbeatMs);
    this.timer.unref();
  }

  private stopBeating(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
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
