import { z } from 'zod';
import type { CheckVerdict } from '../agents/intent/criterion-verifier.js';
import type { CheckpointPort } from './execution-ports.js';
import { StewardCheckpointsInvalidError, type StewardAttempt, type StewardCheckpoints, type StewardUnfinishedAttempt } from './steward.js';

const RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/** What outcomes stored before `checked` existed said of a check the run never reached. */
const LEGACY_UNCHECKED_EVIDENCE = 'not verified';

/**
 * A check's verdict as it is stored. A verdict stored before `checked`
 * existed with the evidence {@link LEGACY_UNCHECKED_EVIDENCE} was never
 * judged, and reads back as unchecked.
 */
export const CheckVerdictSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['criterion', 'non-goal']),
  statement: z.string(),
  met: z.boolean(),
  checked: z.literal(false).optional(),
  evidence: z.string(),
}).transform(({ checked, ...judged }): CheckVerdict => (
  checked === false || (!judged.met && judged.evidence === LEGACY_UNCHECKED_EVIDENCE) ? { ...judged, checked: false } : judged
)) satisfies z.ZodType<CheckVerdict>;

/** An attempt of the Steward that ended, as it is stored. */
export const StewardAttemptSchema = z.strictObject({
  attempt: z.number().int(),
  executionId: z.string(),
  runStatus: z.enum(RUN_STATUSES),
  output: z.string(),
  runCostUsd: z.number(),
  verifyCostUsd: z.number(),
  verdicts: z.array(CheckVerdictSchema),
}) satisfies z.ZodType<StewardAttempt>;

const StewardUnfinishedAttemptSchema = z.strictObject({
  attempt: z.number().int().positive(),
  run: z.strictObject({ executionId: z.string().min(1), maxCostUsd: z.number() }).nullable(),
  spentUsd: z.number().nonnegative(),
}) satisfies z.ZodType<StewardUnfinishedAttempt>;

/** Prefix of the checkpoint ids an outcome job saves its attempts under. */
export const OUTCOME_ATTEMPT_STEP_PREFIX = 'steward.attempt:';

/**
 * The Steward's attempts of one delivery, saved in a job's checkpoints under
 * `stepPrefix`: one step per attempt, `started` while it is unfinished and
 * `completed` once it ended. A job that delivers several tasks (an architect
 * run, one per dev case) gives each its own prefix. Saves are fenced by the
 * job's lease, so an attempt that lost the job cannot write over the one
 * that holds it.
 *
 * @param stepPrefix must not be a prefix of another delivery's in the same job.
 */
export function stewardCheckpoints(jobId: string, port: CheckpointPort, stepPrefix: string = OUTCOME_ATTEMPT_STEP_PREFIX): StewardCheckpoints {
  const stepId = (attempt: number): string => `${stepPrefix}${attempt}`;
  return {
    async load() {
      const ended: StewardAttempt[] = [];
      const unfinished: StewardUnfinishedAttempt[] = [];
      for (const entry of await port.list(jobId)) {
        if (!entry.stepId.startsWith(stepPrefix) || !/^\d+$/.test(entry.stepId.slice(stepPrefix.length))) continue;
        const saved: unknown = JSON.parse(entry.output);
        if (entry.state === 'completed') ended.push(StewardAttemptSchema.parse(saved));
        else if (entry.state === 'started') unfinished.push(StewardUnfinishedAttemptSchema.parse(saved));
      }
      if (unfinished.length > 1) throw new StewardCheckpointsInvalidError(`${unfinished.length} attempts are saved unfinished`);
      return { ended: ended.sort((a, b) => a.attempt - b.attempt), unfinished: unfinished[0] ?? null };
    },
    async saveUnfinished(attempt) {
      await port.save({ executionId: jobId, stepId: stepId(attempt.attempt), state: 'started', output: JSON.stringify(attempt), metadata: { costUsd: attempt.spentUsd } });
    },
    async saveEnded(attempt) {
      await port.save({ executionId: jobId, stepId: stepId(attempt.attempt), state: 'completed', output: JSON.stringify(attempt), metadata: { costUsd: attempt.runCostUsd + attempt.verifyCostUsd } });
    },
  };
}
