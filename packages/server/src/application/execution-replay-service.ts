import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Execution, ExecutionReplay, Manifest, ReplayDiffSummary } from '@promptsheon/shared';
import type { ExecutionJob, ManifestRun, ManifestRunJob } from '../repos/execution-job.js';
import { ExclusiveJobConflictError } from '../repos/execution-job.js';
import type { ReplayLineage } from './execution-service.js';
import type { ManifestRunView } from './manifest-run-service.js';
import type { PreconditionCheck } from './precondition-gate.js';
import { quotaRefusalOf } from './durable-execution-service.js';

/** The execution records and replay lineage a replay reads and writes. */
export interface ReplayExecutionStore {
  findByIdInOrg(id: string, organizationId: string): Execution | null;
  findReplayContextInOrg(id: string, organizationId: string): { execution: Execution; manifestHash: string; parsedInputs: Record<string, unknown> } | null;
  findReplayOfRun(originalId: string, runId: string): ExecutionReplay | null;
  recordReplay(data: {
    originalExecutionId: string;
    replayExecutionId: string | null;
    outcome: ExecutionReplay['outcome'];
    inputsMatch: boolean;
    manifestMatch: boolean;
    modelMatch: boolean;
    environmentMatch: boolean;
    diffSummary: string | null;
  }): ExecutionReplay;
  incrementReplayCount(id: string): number | null;
}

/** Port for the durable queue a replay runs on, as a manifest run. */
export interface ReplayRunQueue {
  submitManifestRun(input: {
    organizationId: string;
    executionId: string;
    manifestRun: ManifestRun;
    inputs: Record<string, unknown>;
    actorId?: string | null;
    exclusiveKey?: string;
  }): ManifestRunJob;
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null;
  /** Resolves once the job ends or pauses; aborting `signal` first cancels the job. */
  waitForEnd(organizationId: string, id: string, signal?: AbortSignal): Promise<ExecutionJob>;
}

const ReplayDiffSummarySchema = z.object({
  addedNodes: z.array(z.string()),
  removedNodes: z.array(z.string()),
  changedNodes: z.array(z.object({ nodeId: z.string(), originalOutput: z.string(), replayOutput: z.string() })),
  totalCostDeltaUsd: z.number(),
  totalLatencyDeltaMs: z.number(),
}) satisfies z.ZodType<ReplayDiffSummary>;

/**
 * An execution's stored outputs, read as each node's output text by node id:
 * a run stores each node's result (`{ output, ... }`), older rows the text.
 */
const NodeOutputsSchema = z.record(z.string(), z.union([z.string(), z.looseObject({ output: z.string() }).transform((result) => result.output)]));

/** The exclusive key of an execution's replays: one may be unfinished at a time. */
export function replayExclusiveKey(executionId: string): string {
  return `replay:${executionId}`;
}

/** What a replay found once its run recorded it: the two executions, their diff and whether they matched. */
export interface ReplayResult {
  original: Execution;
  replayed: Execution;
  diff: ReplayDiffSummary;
  outcome: 'completed' | 'diverged';
}

/**
 * A replay as its run stands: the run (state, progress, who started it) and,
 * once it recorded the replay, what it found. A replay whose run ended
 * without a trace has a run that failed and no result.
 */
export interface ReplayRunView {
  originalExecutionId: string;
  run: ManifestRunView;
  /** The replay's outcome and diff; null until its run records them, and when it failed without a trace. */
  result: (ReplayResult & { replayExecutionId: string }) | null;
}

/**
 * Replays an execution: re-runs its manifest on its recorded inputs and
 * environment as a durable manifest run of the organization, so a replay
 * keeps the run's checkpoints, grants, drift review, progress, cancel and
 * spend accounting, and outlives the request that asked for it. As the run
 * ends, {@link ended} links the new execution to the original through
 * `replay_of`, counts the replay on the original and records the lineage
 * with a per-node output diff.
 *
 * Replay is intentionally **not** deterministic: LLM outputs depend on
 * temperature, provider state, and stochastic sampling. The diff is the
 * value-add: it surfaces what changed.
 */
export class ExecutionReplayService implements ReplayLineage {
  constructor(
    private readonly executions: ReplayExecutionStore,
    private readonly manifests: {
      findByHashInOrg(hash: string, organizationId: string): Manifest | null;
      /** A capability version whose manifest is `hash`, for an original that recorded none. */
      findCapabilityVersionIdInOrg?(hash: string, organizationId: string): string | null;
    },
    private readonly queue: ReplayRunQueue,
    private readonly runs: { viewOf(job: ExecutionJob): ManifestRunView },
    /** Runs the preconditions of the replayed capability before the replay is queued; without it none are checked. */
    private readonly preconditions?: PreconditionCheck,
  ) {}

  /**
   * Queue a replay of the organization's execution `originalId`, started by
   * `actorId`. Only one replay of an execution may be unfinished at a time.
   *
   * @throws ReplayNotFoundError when the organization has no such execution, or it has no manifest link.
   * @throws ReplayInputsUnavailableError when the execution's inputs were not captured.
   * @throws ReplayManifestMissingError when its manifest is gone; the failed replay is recorded.
   * @throws ReplayBusyError when a replay of the execution is queued or running.
   * @throws ExecutionQueueCapacityError when the organization has too many pending jobs.
   * @throws UserQuotaExceededError when `actorId` is at their daily quota.
   * @throws PreconditionFailedError when a precondition of the replayed capability did not pass; nothing was queued.
   */
  async start(originalId: string, organizationId: string, actorId: string | null): Promise<ReplayRunView> {
    const context = this.executions.findReplayContextInOrg(originalId, organizationId);
    if (!context) throw new ReplayNotFoundError(originalId);
    const { execution: original, manifestHash, parsedInputs } = context;
    if (!this.manifests.findByHashInOrg(manifestHash, organizationId)) {
      this.executions.recordReplay({
        originalExecutionId: originalId,
        replayExecutionId: null,
        outcome: 'failed',
        inputsMatch: true,
        manifestMatch: false,
        modelMatch: true,
        environmentMatch: true,
        diffSummary: JSON.stringify({ reason: 'manifest_missing', manifestHash }),
      });
      throw new ReplayManifestMissingError(originalId, manifestHash);
    }
    const capabilityVersionId = original.capabilityVersionId ?? this.manifests.findCapabilityVersionIdInOrg?.(manifestHash, organizationId) ?? null;
    if (this.preconditions && capabilityVersionId !== null) {
      await this.preconditions.assertSatisfied({ organizationId, capabilityVersionId, actorId });
    }
    let job: ManifestRunJob;
    try {
      job = this.queue.submitManifestRun({
        organizationId,
        executionId: randomUUID(),
        actorId,
        exclusiveKey: replayExclusiveKey(original.id),
        // The original's manifest, whatever release is active now.
        manifestRun: {
          manifestHash, environment: original.environment, releaseId: null, preview: false, traceId: null, replayOf: original.id,
          // The replay is a run of the original's capability version, whichever others share its manifest.
          ...(original.capabilityVersionId === null ? {} : { capabilityVersionId: original.capabilityVersionId }),
        },
        inputs: parsedInputs,
      });
    } catch (error) {
      if (error instanceof ExclusiveJobConflictError) throw new ReplayBusyError(originalId);
      throw error;
    }
    return this.viewOf(organizationId, original.id, job);
  }

  /**
   * The newest replay of the organization's execution, finished or not, or
   * null when it was never replayed as a run.
   *
   * @throws ReplayNotFoundError when the organization has no such execution.
   */
  latest(organizationId: string, originalId: string): ReplayRunView | null {
    if (!this.executions.findByIdInOrg(originalId, organizationId)) throw new ReplayNotFoundError(originalId);
    const job = this.queue.findLatestByExclusiveKey(organizationId, replayExclusiveKey(originalId));
    return job?.kind === 'manifest-run' && job.manifestRun.replayOf === originalId ? this.viewOf(organizationId, originalId, job) : null;
  }

  /**
   * Wait until the replay's run ends, and return the replay as it then
   * stands. Aborting `signal` first cancels the run.
   *
   * @throws ServerStoppingError when this server starts shutting down first.
   * @throws UserQuotaExceededError when the replay's hold no longer fitted its starter's daily
   *   quota once a worker started it; the run failed without running.
   */
  async waitForEnd(organizationId: string, originalId: string, jobId: string, signal?: AbortSignal): Promise<ReplayRunView> {
    const ended = await this.queue.waitForEnd(organizationId, jobId, signal);
    const refusal = quotaRefusalOf(ended);
    if (refusal) throw refusal;
    return this.viewOf(organizationId, originalId, ended);
  }

  /**
   * Record how a replay run ended against the execution it replays: the
   * execution service calls this once per execution record the run writes.
   * With node outputs, the replay is diffed against the original and counted
   * on it; without, it is recorded as failed with the run's error.
   */
  ended(input: Parameters<ReplayLineage['ended']>[0]): void {
    const original = this.executions.findByIdInOrg(input.originalExecutionId, input.organizationId);
    const replayed = input.replayExecutionId === null ? null : this.executions.findByIdInOrg(input.replayExecutionId, input.organizationId);
    if (!original) return;
    const matches = {
      inputsMatch: true,
      manifestMatch: true,
      modelMatch: replayed !== null && replayed.model === original.model && replayed.provider === original.provider,
      environmentMatch: replayed !== null && replayed.environment === original.environment,
    };
    if (input.nodeOutputs === null || replayed === null) {
      this.executions.recordReplay({
        originalExecutionId: original.id,
        replayExecutionId: input.replayExecutionId,
        outcome: 'failed',
        ...matches,
        diffSummary: JSON.stringify({ reason: 'executor_failed', error: input.error }),
      });
      return;
    }
    const diff = diffOf(original, replayed, input.nodeOutputs);
    this.executions.incrementReplayCount(original.id);
    this.executions.recordReplay({
      originalExecutionId: original.id,
      replayExecutionId: replayed.id,
      outcome: isUnchanged(diff) ? 'completed' : 'diverged',
      ...matches,
      diffSummary: JSON.stringify(diff),
    });
  }

  private viewOf(organizationId: string, originalId: string, job: ExecutionJob): ReplayRunView {
    const run = this.runs.viewOf(job);
    const recorded = this.executions.findReplayOfRun(originalId, job.id);
    const original = this.executions.findByIdInOrg(originalId, organizationId);
    const replayed = recorded?.replayExecutionId ? this.executions.findByIdInOrg(recorded.replayExecutionId, organizationId) : null;
    const diff = recorded && (recorded.outcome === 'completed' || recorded.outcome === 'diverged') && recorded.diffSummary !== null
      ? ReplayDiffSummarySchema.parse(JSON.parse(recorded.diffSummary))
      : null;
    return {
      originalExecutionId: originalId,
      run,
      result: recorded && original && replayed && diff && (recorded.outcome === 'completed' || recorded.outcome === 'diverged')
        ? { replayExecutionId: replayed.id, original, replayed, diff, outcome: recorded.outcome }
        : null,
    };
  }
}

/** The per-node output diff of a replay against its original, with the cost and latency deltas. */
function diffOf(original: Execution, replayed: Execution, replayOutputs: Record<string, string>): ReplayDiffSummary {
  let originalOutputs: Record<string, string> = {};
  try {
    // An original whose outputs are not node outputs diffs as having none.
    originalOutputs = NodeOutputsSchema.catch({}).parse(JSON.parse(original.outputs));
  } catch {
    originalOutputs = {};
  }
  const originalNodeIds = new Set(Object.keys(originalOutputs));
  const replayNodeIds = new Set(Object.keys(replayOutputs));
  const changedNodes: ReplayDiffSummary['changedNodes'] = [];
  for (const nodeId of originalNodeIds) {
    if (!replayNodeIds.has(nodeId)) continue;
    const before = originalOutputs[nodeId] ?? '';
    const after = replayOutputs[nodeId] ?? '';
    if (before !== after) changedNodes.push({ nodeId, originalOutput: before, replayOutput: after });
  }
  return {
    addedNodes: [...replayNodeIds].filter((id) => !originalNodeIds.has(id)),
    removedNodes: [...originalNodeIds].filter((id) => !replayNodeIds.has(id)),
    changedNodes,
    totalCostDeltaUsd: replayed.costUsd - original.costUsd,
    totalLatencyDeltaMs: replayed.latencyMs - original.latencyMs,
  };
}

function isUnchanged(diff: ReplayDiffSummary): boolean {
  return diff.changedNodes.length === 0 && diff.addedNodes.length === 0 && diff.removedNodes.length === 0;
}

/** Raised when the execution to replay does not exist in the organization. */
export class ReplayNotFoundError extends Error {
  constructor(public readonly executionId: string) {
    super(`execution ${executionId} not found or has no replayable manifest link`);
    this.name = 'ReplayNotFoundError';
  }
}

/** Raised when the manifest an execution ran is no longer stored, so it cannot be replayed. */
export class ReplayManifestMissingError extends Error {
  constructor(
    public readonly executionId: string,
    public readonly manifestHash: string,
  ) {
    super(`manifest ${manifestHash} referenced by execution ${executionId} is no longer in the CAS`);
    this.name = 'ReplayManifestMissingError';
  }
}

/** Raised when a replay of the execution is already queued or running. */
export class ReplayBusyError extends Error {
  constructor(public readonly executionId: string) {
    super(`a replay of execution ${executionId} is already running; wait for it to finish or cancel it`);
    this.name = 'ReplayBusyError';
  }
}
