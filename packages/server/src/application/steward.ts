import { randomUUID } from 'node:crypto';
import type { IntentSpec } from '@promptsheon/shared';
import { outcomeChecks, type CheckVerdict, type CriterionVerifier, type OutcomeCheck } from '../agents/intent/criterion-verifier.js';
import { actualFromTrace } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import { describeRunFailure } from './run-failure.js';

/** Most attempts at one outcome: the first run and up to two revisions. */
export const STEWARD_MAX_ATTEMPTS = 3;
/** What one check's verification is assumed to cost before any has been measured. */
const DEFAULT_VERIFY_RESERVE_USD_PER_CHECK = 0.002;
/** Most of an outcome's budget held back for verification before a round has been measured. */
const MAX_VERIFY_RESERVE_SHARE = 0.25;

/** What the Steward reads of a run: how it ended, what it cost, and each node's output. */
export interface StewardRunTrace {
  status: ExecutionTrace['status'];
  totalCost: number;
  error?: string | undefined;
  nodeResults: Record<string, { output: string }>;
}

/** Runs the agent of a manifest once; durable manifest runs in production. */
export interface StewardRunner {
  execute(manifestHash: string, options: ExecuteOptions): Promise<StewardRunTrace>;
}

/** Dependencies of {@link Steward}. */
export interface StewardDeps {
  runner: StewardRunner;
  /** A verifier billed to the organization that reports each call's cost to `onSpent`. */
  verifierFor(organizationId: string, onSpent: (costUsd: number) => void): CriterionVerifier;
  /** Cost reserved per check for verification until a round has been measured. */
  verifyReserveUsdPerCheck?: number;
}

/** One outcome to deliver: a task for an agent built from a confirmed intent. */
export interface StewardTask {
  organizationId: string;
  manifestHash: string;
  inputs: Record<string, unknown>;
  spec: Pick<IntentSpec, 'criteria' | 'nonGoals' | 'budget'>;
  userId?: string;
  signal?: AbortSignal;
  /** Told as each attempt's run and verification start, and as each attempt ends. */
  onProgress?: (event: StewardProgressEvent) => void;
  /**
   * Where each attempt is saved as it starts and ends. Given, a delivery of
   * the same task run again after an interruption continues from what it
   * saved instead of starting over.
   */
  checkpoints?: StewardCheckpoints;
}

/** The run of an attempt: its execution id and the budget it was given. */
export interface StewardAttemptRun {
  executionId: string;
  maxCostUsd: number;
}

/**
 * An attempt a delivery started and did not end, because an interruption (a
 * server shutting down) stopped it. A delivery run again redoes it.
 */
export interface StewardUnfinishedAttempt {
  attempt: number;
  /**
   * The run under way when the delivery stopped, which the redo rejoins: a
   * durable run continues from its own checkpoints, and the cost it reports
   * includes what it spent before. Null when the run itself ended cancelled,
   * so the redo is a fresh run.
   */
  run: StewardAttemptRun | null;
  /** What runs of this attempt that ended cancelled spent; it counts toward the budget. */
  spentUsd: number;
}

/** What earlier, interrupted deliveries of a task saved: the attempts they ended, in order, and the one left unfinished. */
export interface StewardSavedAttempts {
  ended: StewardAttempt[];
  unfinished: StewardUnfinishedAttempt | null;
}

/**
 * Durable store of one task's attempts. A save that fails stops the
 * delivery, since going on unsaved could spend the budget again once it
 * resumes; after the task's signal aborted, a delivery ending anyway keeps
 * its outcome instead.
 */
export interface StewardCheckpoints {
  load(): Promise<StewardSavedAttempts>;
  /** Save an attempt that has not ended: as its run starts, and when an interruption cancels that run. */
  saveUnfinished(attempt: StewardUnfinishedAttempt): Promise<void>;
  /** Save an attempt that ended; it replaces the attempt's unfinished entry. */
  saveEnded(attempt: StewardAttempt): Promise<void>;
}

/** Saved attempts that do not follow one another from the first: they cannot be continued from. */
export class StewardCheckpointsInvalidError extends Error {
  constructor(message: string) {
    super(`the saved attempts of this outcome cannot be continued from: ${message}`);
    this.name = 'StewardCheckpointsInvalidError';
  }
}

/** One attempt as it ended, without its output: what it cost and how many checks it met. */
export interface StewardAttemptSummary {
  attempt: number;
  executionId: string;
  runStatus: ExecutionTrace['status'];
  runCostUsd: number;
  verifyCostUsd: number;
  /** Checks verified; zero when the run did not complete, so nothing was verified. */
  checks: number;
  met: number;
}

/**
 * What the Steward reports as it goes: an attempt's run starting, its
 * verification starting, and the attempt ending.
 */
export type StewardProgressEvent =
  | { kind: 'attempt-started'; attempt: number; executionId: string }
  | { kind: 'verify-started'; attempt: number }
  | { kind: 'attempt-ended'; summary: StewardAttemptSummary };

/** One run of the agent and its verification. */
export interface StewardAttempt {
  attempt: number;
  executionId: string;
  runStatus: ExecutionTrace['status'];
  output: string;
  runCostUsd: number;
  verifyCostUsd: number;
  verdicts: CheckVerdict[];
}

/**
 * How an outcome ended. `delivered`: every criterion and non-goal verified
 * met. `incomplete`: the budget or the attempts ran out with checks unmet,
 * listed in `missing`. `failed`: a run did not complete, so there was
 * nothing to verify.
 */
export interface StewardOutcome {
  status: 'delivered' | 'incomplete' | 'failed';
  output: string | null;
  attempts: StewardAttempt[];
  /** The checks the last attempt did not meet, with the verifier's evidence. */
  missing: CheckVerdict[];
  costUsd: number;
  budgetUsd: number;
  /** Why it ended, in one plain sentence. */
  reason: string;
  /** The full message of the run failure the outcome ended on, server paths removed, when it says more than `reason`. */
  detail?: string;
}

/**
 * Delivers one outcome for an agent built from a confirmed intent, with no
 * person in the loop. It runs the agent, then has a fresh goldfish verifier
 * check every acceptance criterion and non-goal on the result. While checks
 * are unmet and the intent's per-run budget allows, it runs the agent again
 * with the unmet checks and their evidence in its memory. It delivers only
 * a result every check passed, and otherwise reports exactly which checks
 * are missing. Verification is billed to the same budget as the runs.
 *
 * With {@link StewardTask.checkpoints}, a delivery an interruption stopped
 * continues when it is run again: each attempt it ended is taken as saved,
 * with its spend, through the same rules that decide whether to deliver,
 * revise or stop; the attempt it left unfinished is redone, and what that
 * attempt's cancelled runs spent still counts. So one budget covers every
 * pass together.
 */
export class Steward {
  constructor(private readonly deps: StewardDeps) {}

  async deliver(task: StewardTask): Promise<StewardOutcome> {
    const checks = outcomeChecks(task.spec);
    const budgetUsd = task.spec.budget.maxCostUsdPerRun;
    const attempts: StewardAttempt[] = [];
    let spent = 0;
    let verifyReserve = Math.min(checks.length * (this.deps.verifyReserveUsdPerCheck ?? DEFAULT_VERIFY_RESERVE_USD_PER_CHECK), budgetUsd * MAX_VERIFY_RESERVE_SHARE);
    let feedback: string[] = [];
    const end = (status: StewardOutcome['status'], reason: string, missing: CheckVerdict[], output: string | null, detail?: string): StewardOutcome =>
      ({ status, output, attempts, missing, costUsd: spent, budgetUsd, reason, ...(detail === undefined ? {} : { detail }) });

    if (checks.length === 0) return end('failed', 'the intent has no acceptance criteria to verify an outcome against', [], null);
    const saved = task.checkpoints ? continuable(await task.checkpoints.load()) : { ended: [], unfinished: null };

    for (let attempt = 1; attempt <= STEWARD_MAX_ATTEMPTS; attempt += 1) {
      const last = attempts.at(-1);
      let record: StewardAttempt;
      // Why a run that did not complete failed; a saved attempt kept only its status.
      let failure: string;
      const ended = saved.ended[attempt - 1];
      if (ended) {
        // Ended before an interruption: what it found and what it spent stand.
        record = ended;
        failure = ended.runStatus;
        spent += ended.runCostUsd + ended.verifyCostUsd;
      } else {
        const unfinished = saved.unfinished?.attempt === attempt ? saved.unfinished : null;
        const priorSpentUsd = unfinished?.spentUsd ?? 0;
        spent += priorSpentUsd;
        const runBudget = budgetUsd - spent - verifyReserve;
        // A rejoined run keeps the budget it was given when it started, from this same spend.
        const rejoined = unfinished?.run ?? null;
        if (!rejoined && runBudget <= 0) {
          return end('incomplete', `the budget of $${budgetUsd.toFixed(4)} cannot cover another attempt and its verification`, last ? unmet(last) : unverified(checks), last?.output ?? null);
        }
        const run = rejoined ?? { executionId: `steward-${randomUUID()}`, maxCostUsd: runBudget };
        // A run starts only once it is saved, so a resumed delivery knows of it.
        if (task.signal?.aborted || !(await save(task, (checkpoints) => checkpoints.saveUnfinished({ attempt, run, spentUsd: priorSpentUsd })))) {
          return end('failed', 'cancelled', last ? unmet(last) : unverified(checks), null);
        }
        ({ record, failure } = await this.attempt(task, checks, { attempt, run, feedback, priorSpentUsd }));
        spent += record.runCostUsd + record.verifyCostUsd;
      }
      attempts.push(record);

      if (record.runStatus !== 'completed') {
        const { summary, detail } = describeRunFailure(failure);
        // A revision that could not finish leaves the last verified result, and what it missed, as the answer.
        if (last) return end('incomplete', `attempt ${attempt} did not complete: ${summary}`, unmet(last), last.output, detail);
        return end('failed', `the run did not complete: ${summary}`, unverified(checks), null, detail);
      }
      verifyReserve = Math.max(verifyReserve, record.verifyCostUsd);
      const missing = unmet(record);
      if (missing.length === 0) return end('delivered', `all ${checks.length} checks verified on attempt ${attempt}`, [], record.output);
      feedback = [revisionNote(attempt, missing)];
    }
    const last = attempts.at(-1);
    return end('incomplete', `${STEWARD_MAX_ATTEMPTS} attempts left checks unmet`, last ? unmet(last) : unverified(checks), last?.output ?? null);
  }

  /**
   * Run one attempt, saved as started, and verify its result, saving it as
   * it ends. A run the task's signal cancelled leaves the attempt unfinished,
   * saved with what it spent, so a delivery run again redoes it and counts that.
   */
  private async attempt(
    task: StewardTask,
    checks: readonly OutcomeCheck[],
    planned: { attempt: number; run: StewardAttemptRun; feedback: readonly string[]; priorSpentUsd: number },
  ): Promise<{ record: StewardAttempt; failure: string }> {
    const { attempt, run, priorSpentUsd } = planned;
    const { executionId } = run;
    report(task, { kind: 'attempt-started', attempt, executionId });
    const trace = await this.deps.runner.execute(task.manifestHash, {
      executionId,
      inputs: task.inputs,
      ...(planned.feedback.length > 0 ? { memory: [...planned.feedback] } : {}),
      organizationId: task.organizationId,
      ...(task.userId ? { userId: task.userId } : {}),
      maxCostUsd: run.maxCostUsd,
      ...(task.signal ? { signal: task.signal } : {}),
    });
    const { output } = actualFromTrace(trace);
    if (trace.status !== 'completed') {
      const record: StewardAttempt = { attempt, executionId, runStatus: trace.status, output, runCostUsd: trace.totalCost, verifyCostUsd: 0, verdicts: [] };
      if (trace.status === 'cancelled' && task.signal?.aborted) {
        await save(task, (checkpoints) => checkpoints.saveUnfinished({ attempt, run: null, spentUsd: priorSpentUsd + trace.totalCost }));
      } else {
        await save(task, (checkpoints) => checkpoints.saveEnded(record));
      }
      report(task, { kind: 'attempt-ended', summary: summaryOf(record) });
      return { record, failure: trace.error ?? trace.status };
    }

    let verifyCost = 0;
    report(task, { kind: 'verify-started', attempt });
    const verifier = this.deps.verifierFor(task.organizationId, (costUsd) => { verifyCost += costUsd; });
    const verdicts = await Promise.all(checks.map((check) => verifyFailClosed(verifier, check, { inputs: task.inputs, output })));
    const record: StewardAttempt = { attempt, executionId, runStatus: trace.status, output, runCostUsd: trace.totalCost, verifyCostUsd: verifyCost, verdicts };
    await save(task, (checkpoints) => checkpoints.saveEnded(record));
    report(task, { kind: 'attempt-ended', summary: summaryOf(record) });
    return { record, failure: trace.status };
  }
}

/**
 * Save to the task's checkpoints; true once saved, or when it has none. A
 * save that fails stops the delivery by throwing, unless the task's signal
 * already aborted: then the delivery is ending anyway, so it returns false
 * and the delivery's outcome stands. A job a person cancelled no longer
 * holds its checkpoints, so its saves are refused; a job a shutdown stops
 * still does, so the saves a resumed delivery continues from are made.
 */
async function save(task: StewardTask, write: (checkpoints: StewardCheckpoints) => Promise<void>): Promise<boolean> {
  if (!task.checkpoints) return true;
  try {
    await write(task.checkpoints);
    return true;
  } catch (error) {
    if (task.signal?.aborted) return false;
    throw error;
  }
}

/**
 * Saved attempts as a delivery can continue from them: the ended ones are
 * the first attempts in order, and the unfinished one follows them.
 *
 * @throws StewardCheckpointsInvalidError when they are not.
 */
function continuable(saved: StewardSavedAttempts): StewardSavedAttempts {
  saved.ended.forEach((attempt, index) => {
    if (attempt.attempt !== index + 1) throw new StewardCheckpointsInvalidError(`attempt ${attempt.attempt} is saved where attempt ${index + 1} belongs`);
  });
  if (saved.ended.length > STEWARD_MAX_ATTEMPTS) throw new StewardCheckpointsInvalidError(`${saved.ended.length} attempts are saved; at most ${STEWARD_MAX_ATTEMPTS} are made`);
  const unfinished = saved.unfinished;
  if (unfinished && unfinished.attempt !== saved.ended.length + 1) {
    throw new StewardCheckpointsInvalidError(`unfinished attempt ${unfinished.attempt} does not follow the ${saved.ended.length} ended`);
  }
  return saved;
}

/** Tell the task's listener how far the outcome got; a listener that fails never stops the outcome. */
function report(task: StewardTask, event: StewardProgressEvent): void {
  try {
    task.onProgress?.(event);
  } catch {
    // Progress is a view of the outcome; the outcome itself stays authoritative.
  }
}

function summaryOf(attempt: StewardAttempt): StewardAttemptSummary {
  return {
    attempt: attempt.attempt,
    executionId: attempt.executionId,
    runStatus: attempt.runStatus,
    runCostUsd: attempt.runCostUsd,
    verifyCostUsd: attempt.verifyCostUsd,
    checks: attempt.verdicts.length,
    met: attempt.verdicts.filter((verdict) => verdict.met).length,
  };
}

/** A check whose verification failed is not met, since an outcome is delivered only on positive evidence, and is marked unchecked. */
async function verifyFailClosed(verifier: CriterionVerifier, check: OutcomeCheck, task: { inputs: Record<string, unknown>; output: string }): Promise<CheckVerdict> {
  try {
    return await verifier.verify(check, task);
  } catch (error) {
    return { ...check, met: false, checked: false, evidence: `could not be verified: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function unmet(attempt: StewardAttempt): CheckVerdict[] {
  return attempt.verdicts.filter((verdict) => !verdict.met);
}

/** Every check, none of them judged: the outcome ended before there was a result to verify. */
function unverified(checks: readonly OutcomeCheck[]): CheckVerdict[] {
  return checks.map((check) => ({ ...check, met: false, checked: false, evidence: 'not checked: the outcome ended before a result could be verified' }));
}

/** What the agent is told before it tries again: the requirements its last result missed, and why. */
function revisionNote(attempt: number, missing: readonly CheckVerdict[]): string {
  const lines = missing.map((verdict) => `- ${verdict.kind === 'non-goal' ? 'Must not' : 'Must'}: ${verdict.statement}\n  Reviewer: ${verdict.evidence}`);
  return `Your result on attempt ${attempt} for this same task was reviewed and did not meet these requirements. Produce a new result that meets them:\n${lines.join('\n')}`;
}
