import { randomUUID } from 'node:crypto';
import type { IntentSpec } from '@promptsheon/shared';
import { outcomeChecks, type CheckVerdict, type CriterionVerifier, type OutcomeCheck } from '../agents/intent/criterion-verifier.js';
import { actualFromTrace } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';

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
  reason: string;
}

/**
 * Delivers one outcome for an agent built from a confirmed intent, with no
 * person in the loop. It runs the agent, then has a fresh goldfish verifier
 * check every acceptance criterion and non-goal on the result. While checks
 * are unmet and the intent's per-run budget allows, it runs the agent again
 * with the unmet checks and their evidence in its memory. It delivers only
 * a result every check passed, and otherwise reports exactly which checks
 * are missing. Verification is billed to the same budget as the runs.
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
    const end = (status: StewardOutcome['status'], reason: string, missing: CheckVerdict[], output: string | null): StewardOutcome =>
      ({ status, output, attempts, missing, costUsd: spent, budgetUsd, reason });

    if (checks.length === 0) return end('failed', 'the intent has no acceptance criteria to verify an outcome against', [], null);

    for (let attempt = 1; attempt <= STEWARD_MAX_ATTEMPTS; attempt += 1) {
      const runBudget = budgetUsd - spent - verifyReserve;
      const last = attempts.at(-1);
      if (runBudget <= 0) {
        return end('incomplete', `the budget of $${budgetUsd.toFixed(4)} cannot cover another attempt and its verification`, last ? unmet(last) : unverified(checks), last?.output ?? null);
      }
      if (task.signal?.aborted) return end('failed', 'cancelled', last ? unmet(last) : unverified(checks), null);

      const executionId = `steward-${randomUUID()}`;
      report(task, { kind: 'attempt-started', attempt, executionId });
      const trace = await this.deps.runner.execute(task.manifestHash, {
        executionId,
        inputs: task.inputs,
        ...(feedback.length > 0 ? { memory: feedback } : {}),
        organizationId: task.organizationId,
        ...(task.userId ? { userId: task.userId } : {}),
        maxCostUsd: runBudget,
        ...(task.signal ? { signal: task.signal } : {}),
      });
      spent += trace.totalCost;
      const { output } = actualFromTrace(trace);
      if (trace.status !== 'completed') {
        const failedAttempt: StewardAttempt = { attempt, executionId, runStatus: trace.status, output, runCostUsd: trace.totalCost, verifyCostUsd: 0, verdicts: [] };
        attempts.push(failedAttempt);
        report(task, { kind: 'attempt-ended', summary: summaryOf(failedAttempt) });
        const failure = trace.error ?? trace.status;
        // A revision that could not finish leaves the last verified result, and what it missed, as the answer.
        if (last) return end('incomplete', `attempt ${attempt} did not complete: ${failure}`, unmet(last), last.output);
        return end('failed', `the run did not complete: ${failure}`, unverified(checks), null);
      }

      let verifyCost = 0;
      report(task, { kind: 'verify-started', attempt });
      const verifier = this.deps.verifierFor(task.organizationId, (costUsd) => { verifyCost += costUsd; });
      const verdicts = await Promise.all(checks.map((check) => verifyFailClosed(verifier, check, { inputs: task.inputs, output })));
      spent += verifyCost;
      verifyReserve = Math.max(verifyReserve, verifyCost);
      const record: StewardAttempt = { attempt, executionId, runStatus: trace.status, output, runCostUsd: trace.totalCost, verifyCostUsd: verifyCost, verdicts };
      attempts.push(record);
      report(task, { kind: 'attempt-ended', summary: summaryOf(record) });

      const missing = unmet(record);
      if (missing.length === 0) return end('delivered', `all ${checks.length} checks verified on attempt ${attempt}`, [], output);
      feedback = [revisionNote(attempt, missing)];
    }
    const last = attempts.at(-1);
    return end('incomplete', `${STEWARD_MAX_ATTEMPTS} attempts left checks unmet`, last ? unmet(last) : unverified(checks), last?.output ?? null);
  }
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

/** A check whose verification failed is not met: an outcome is delivered only on positive evidence. */
async function verifyFailClosed(verifier: CriterionVerifier, check: OutcomeCheck, task: { inputs: Record<string, unknown>; output: string }): Promise<CheckVerdict> {
  try {
    return await verifier.verify(check, task);
  } catch (error) {
    return { ...check, met: false, evidence: `could not be verified: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function unmet(attempt: StewardAttempt): CheckVerdict[] {
  return attempt.verdicts.filter((verdict) => !verdict.met);
}

function unverified(checks: readonly OutcomeCheck[]): CheckVerdict[] {
  return checks.map((check) => ({ ...check, met: false, evidence: 'not verified' }));
}

/** What the agent is told before it tries again: the requirements its last result missed, and why. */
function revisionNote(attempt: number, missing: readonly CheckVerdict[]): string {
  const lines = missing.map((verdict) => `- ${verdict.kind === 'non-goal' ? 'Must not' : 'Must'}: ${verdict.statement}\n  Reviewer: ${verdict.evidence}`);
  return `Your result on attempt ${attempt} for this same task was reviewed and did not meet these requirements. Produce a new result that meets them:\n${lines.join('\n')}`;
}
