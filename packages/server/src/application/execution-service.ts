import type { CanaryRequestContext, Manifest } from '@promptsheon/shared';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { safeErrorMessage } from '../observability/error-message.js';
import { ExecutionTimeoutError } from '../agents/executor/executor.js';
import type { ExecutionJob, LiveSample, ManifestRun, ManifestRunJob } from '../repos/execution-job.js';
import type { NodeReview } from '../agents/executor/executor.js';
import { ExecutionPausedError, ExecutionWorkError, type ExecutionWorkContext } from './durable-execution-worker.js';
import { NO_REACH, type AgentPermissions, type CheckpointPort, type DataClass, type ToolAuthorizer } from './execution-ports.js';
import type { ManifestToolAccess } from '../repos/intent.js';
import { PreconditionFailedError, type PreconditionCheck } from './precondition-gate.js';
import type { CanaryRelease } from './canary-routing.js';
import { liveSampleOf } from './canary-live-traffic.js';
import { SettingsMissingError } from './capability-settings.js';
import type { RunSetting } from '../agents/executor/prompt.js';
import { quotaRefusalOf } from './durable-execution-service.js';

/**
 * The trace of a run as stored on its job and returned to the caller. The
 * fields this service reads are checked; the executor's other fields (node
 * status, tool calls, retry hints) are kept as they are.
 */
const ExecutionTraceSchema = z.looseObject({
  executionId: z.string(),
  manifestHash: z.string(),
  status: z.enum(['completed', 'failed', 'cancelled']),
  startedAt: z.string(),
  endedAt: z.string(),
  nodeResults: z.record(z.string(), z.looseObject({ output: z.string() })),
  totalCost: z.number(),
  totalLatencyMs: z.number(),
  totalTokens: z.number(),
  error: z.string().optional(),
  retryable: z.boolean().optional(),
  timedOut: z.boolean().optional(),
  retryAfterMs: z.number().optional(),
  pausedFor: z.string().optional(),
});

/** The trace shape persisted and returned by an execution run. */
type ExecutionTrace = z.infer<typeof ExecutionTraceSchema>;

/** Options supplied by the HTTP adapter to an execution run. */
export interface ExecutionRunOptions {
  executionId: string;
  inputs: Record<string, unknown>;
  environment: string;
  organizationId?: string;
  traceId?: string;
  signal?: AbortSignal;
  /** Allow a saved draft to run before it has an active release. */
  preview?: boolean;
  /** The agent's memory for this run, oldest first. */
  memory?: string[];
  /** Most this run may spend on models. */
  maxCostUsd?: number;
  /** The person who started the run, who may cancel it, as may an admin. */
  actorId?: string | null;
  /** What canary segments may match of the request that started the run; without it only untargeted canaries can serve it. */
  routing?: CanaryRequestContext;
}

/** Port for loading an organization-owned manifest. */
export interface ExecutionManifestStore {
  findByHashInOrg(hash: string, organizationId: string): Manifest | null;
  /**
   * A capability version of the organization whose manifest is `hash`. Only
   * a fallback for a run that knows no version of its own: identical
   * manifests of two capabilities share a hash, so it may name the other one.
   */
  findCapabilityVersionIdInOrg?(hash: string, organizationId: string): string | null;
}

/** Port for selecting active releases for an organization-owned manifest. */
export interface ExecutionReleaseStore {
  /** Each active release of the manifest, with the capability version it releases (null when it names none). */
  findActiveByManifestHashInOrg(
    manifestHash: string,
    organizationId: string,
  ): Array<{ id: string; canaryPercent: number; capabilityVersionId: string | null }>;
  /**
   * The canaries that may take traffic from active release `stableId` (same capability and
   * environment), with the hash of the manifest each runs. Without it no canary is routed to.
   */
  findCanariesOfReleaseInOrg?(
    stableId: string,
    organizationId: string,
  ): Array<{ id: string; canaryPercent: number; capabilityVersionId: string | null; segmentExpr: string | null; liveSampleRate?: number; manifestHash: string }>;
}

/** A run drawn into a canary's live-traffic sample, as it ended. */
export interface SampledLiveRun {
  organizationId: string;
  executionJobId: string;
  /** The release that served it: the canary, or its stable release. */
  servedReleaseId: string;
  sample: LiveSample;
  manifest: Manifest;
  inputs: Record<string, unknown>;
  trace: ExecutionTrace;
}

/**
 * Scores a run drawn into a canary's live-traffic sample once it ended. It
 * works in the background: the returned promise never rejects, so the run's
 * outcome never waits on, or fails with, its scoring.
 */
export interface LiveRunScorer {
  score(run: SampledLiveRun): Promise<void>;
}

/** Port for recording trace lifecycle events. */
export interface ExecutionTraceStore {
  startRun(input: {
    organizationId: string;
    /** The person the run's tokens and cost count against, on the per-user leaderboard and quota. */
    actorId?: string | null;
    executionId?: string;
    environment: string;
    name: string;
    model: string | null;
    attributes: Record<string, unknown>;
  }): { id: string };
  finalize(id: string, status: 'success' | 'error', totals: { tokens: number; costUsd: number }): void;
  attachExecution?(traceRunId: string, executionId: string): void;
}

/** Port for running a manifest without coupling the use case to an agent SDK. */
export interface ExecutionRunner {
  execute(
    manifestHash: string,
    manifest: Manifest,
    options: Omit<ExecutionRunOptions, 'environment'> & {
      environment?: string;
      traceRunId: string;
      checkpoints?: CheckpointPort;
      reviewNode?: NodeReviewer;
      permissions?: AgentPermissions;
      awaitingAccess?: readonly string[];
      toolAuthorizer?: ToolAuthorizer;
      settings?: readonly RunSetting[];
    },
  ): Promise<unknown>;
}


/**
 * Reviews a completed node; a returned reason pauses the run for a person.
 * `signal` aborts when the run stops, and the review's model call should end
 * with it; see the executor's `ExecuteOptions.reviewNode`.
 */
export type NodeReviewer = (review: NodeReview, signal: AbortSignal) => Promise<string | undefined>;

/** Port for the durable queue that runs manifest runs. */
export interface ManifestRunQueue {
  submitManifestRun(input: {
    organizationId: string;
    executionId: string;
    manifestRun: ManifestRun;
    inputs: Record<string, unknown>;
    actorId?: string | null;
    exclusiveKey?: string;
  }): ManifestRunJob;
  waitForEnd(organizationId: string, id: string, signal?: AbortSignal): Promise<ExecutionJob>;
}

/** Input accepted by the execution persistence adapter. */
interface ExecutionRecord {
  capabilityVersionId: string | null;
  inputs: string;
  inputHash: string;
  outputs: string;
  model: string;
  provider: string;
  latencyMs: number;
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  error: string;
  traceId: string;
  environment: string;
}

/** Port for persisting the completed execution record. */
export interface ExecutionRecordStore {
  create(record: ExecutionRecord & { replayOf?: string | null }): unknown;
}

/**
 * Records how a replay ended against the execution it replays: told once per
 * execution record a replay run writes, with that record's id and the
 * outputs of each node (null when the run ended without a trace).
 */
export interface ReplayLineage {
  ended(input: {
    organizationId: string;
    originalExecutionId: string;
    replayExecutionId: string | null;
    nodeOutputs: Record<string, string> | null;
    error: string;
  }): void;
}

/** A run queued by {@link ExecutionService.start}, or why none was. */
export type ExecutionStartResult =
  | { kind: 'manifest-not-found' }
  | { kind: 'no-active-release' }
  | { kind: 'queued'; job: ManifestRunJob; pickedReleaseId: string | null };

/** Result of the application execution use case. */
export type ExecutionRunResult =
  | { kind: 'manifest-not-found' }
  | { kind: 'no-active-release' }
  /** The caller went away first and the run was cancelled. */
  | { kind: 'cancelled' }
  /** A watchdog paused the run for a person to resume or cancel; it continues as job `executionJobId`. */
  | { kind: 'paused'; executionJobId: string; reason: string }
  | { kind: 'success'; trace: ExecutionTrace; pickedReleaseId: string | null };

/** A manifest run ended without a trace: its error, already made safe to show. */
export class ManifestRunFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestRunFailedError';
  }
}

/**
 * Coordinates manifest lookup, canary selection, execution, tracing, and
 * persistence. A run is a durable job: {@link ExecutionService.run} queues it
 * and waits for it, and a queue worker runs each attempt through
 * {@link ExecutionService.runAttempt}, so a crash or deploy resumes the run
 * from its checkpoints on another worker instead of losing it.
 */
export class ExecutionService {
  constructor(
    private readonly manifests: ExecutionManifestStore,
    private readonly releases: ExecutionReleaseStore,
    private readonly traces: ExecutionTraceStore,
    private readonly records: ExecutionRecordStore,
    private readonly runner: ExecutionRunner,
    /** Picks the release that serves a request; see `selectByCanary`. */
    private readonly selectRelease: (pool: readonly CanaryRelease[], request: CanaryRequestContext) => string | null,
    private readonly queue?: ManifestRunQueue,
    /** Gives the review each completed node of a run gets; a returned reason pauses the run. */
    private readonly reviewerFor?: (organizationId: string, manifestHash: string) => NodeReviewer | undefined,
    /**
     * The tool access of a manifest an intent built, read at each attempt so a
     * grant made or expired while a run was paused counts when it resumes;
     * null for other manifests, which may call the tools they declare.
     */
    private readonly accessFor?: (organizationId: string, manifestHash: string) => ManifestToolAccess | null,
    /**
     * Spends one call of a grant; false when it has none left or has lapsed.
     * Without it, a granted tool's calls are not counted against its grant.
     */
    private readonly spendGrant?: GrantSpender,
    /** Records each replay run's outcome against the execution it replays; without it replays leave no lineage. */
    private readonly replays?: ReplayLineage,
    /** Runs the preconditions of the run's capability before it starts; without it none are checked. */
    private readonly preconditions?: PreconditionCheck,
    /**
     * The settings a capability version was built with, for every run of it;
     * throws `SettingsMissingError` for a version missing a value. Without
     * it, runs carry no settings.
     */
    private readonly settingsOf?: (organizationId: string, capabilityVersionId: string) => RunSetting[],
    /** Scores the runs drawn into a canary's live-traffic sample; without it none is scored. */
    private readonly liveScoring?: LiveRunScorer,
  ) {}

  /**
   * Queue a run of the organization's manifest and wait for it to end.
   * When `options.signal` aborts first, the run is cancelled.
   *
   * @throws ManifestRunFailedError when the run ended without a trace.
   * @throws PreconditionFailedError when a precondition of the run's capability did not pass; nothing was queued.
   * @throws UserQuotaExceededError when the person starting it is at their daily quota, whether it
   *   was refused at once or once a worker started it and its hold no longer fitted.
   */
  async run(
    manifestHash: string,
    organizationId: string,
    options: ExecutionRunOptions,
  ): Promise<ExecutionRunResult> {
    if (!this.queue) throw new Error('execution service has no run queue');
    const started = await this.start(manifestHash, organizationId, options);
    if (started.kind !== 'queued') return started;
    const { pickedReleaseId } = started;
    const ended = await this.queue.waitForEnd(organizationId, started.job.id, options.signal);
    if (ended.resultJson !== null) {
      return { kind: 'success', trace: ExecutionTraceSchema.parse(JSON.parse(ended.resultJson)), pickedReleaseId };
    }
    if (ended.state === 'cancelled') return { kind: 'cancelled' };
    if (ended.state === 'paused') return { kind: 'paused', executionJobId: ended.id, reason: ended.error ?? 'paused for review' };
    const refusal = quotaRefusalOf(ended);
    if (refusal) throw refusal;
    throw new ManifestRunFailedError(ended.error ?? `execution ${ended.state}`);
  }

  /**
   * Queue a run of the organization's manifest and return at once; the
   * caller follows the job, whose id is `options.executionId`. A preview runs
   * a draft without an active release; otherwise a release is picked as
   * {@link run} picks it: one of the manifest's active releases, or a canary
   * of it whose rule admits the request (`options.routing`), in which case
   * the canary's own manifest runs.
   *
   * @throws UserQuotaExceededError when the person starting it is at their daily quota.
   * @throws PreconditionFailedError when a precondition of the run's capability did not pass; nothing was queued.
   * @throws SettingsMissingError when the run's capability version was built without a value for a setting it declares; nothing was queued.
   */
  async start(manifestHash: string, organizationId: string, options: Omit<ExecutionRunOptions, 'signal'>): Promise<ExecutionStartResult> {
    if (!this.queue) throw new Error('execution service has no run queue');
    // Drafts belong to the organization that saved them, so a preview finds them here too.
    const manifest = this.manifests.findByHashInOrg(manifestHash, organizationId);
    if (!manifest) return { kind: 'manifest-not-found' };

    const activeReleases = this.releases.findActiveByManifestHashInOrg(manifestHash, organizationId);
    const candidates = [
      ...activeReleases.map((release) => ({ ...release, manifestHash })),
      ...activeReleases.flatMap((stable) => (this.releases.findCanariesOfReleaseInOrg?.(stable.id, organizationId) ?? [])
        // A canary whose manifest is not stored could not be run; its stable release keeps the traffic.
        .filter((canary) => this.manifests.findByHashInOrg(canary.manifestHash, organizationId) !== null)
        .map((canary) => ({ ...canary, canaryOf: stable.id }))),
    ];
    const routing = options.routing ?? { organizationId, environment: options.environment };
    const pickedReleaseId = this.selectRelease(candidates, routing);
    if (!pickedReleaseId && !options.preview) return { kind: 'no-active-release' };
    const picked = candidates.find((release) => release.id === pickedReleaseId);
    // The run belongs to the version its release released, not to whichever version shares its manifest's hash.
    const capabilityVersionId = picked?.capabilityVersionId ?? null;
    const runManifestHash = picked?.manifestHash ?? manifestHash;
    const admittedVersionId = capabilityVersionId ?? this.manifests.findCapabilityVersionIdInOrg?.(runManifestHash, organizationId) ?? null;
    await this.assertPreconditions(organizationId, admittedVersionId, options.actorId ?? null);
    this.runSettings(organizationId, admittedVersionId);
    // A preview is not live traffic: it never enters a canary's comparison.
    const liveSample = this.liveScoring && !options.preview ? liveSampleOf(candidates, pickedReleaseId, routing, options.executionId) : null;

    const job = this.queue.submitManifestRun({
      organizationId,
      executionId: options.executionId,
      ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
      manifestRun: {
        // A canary runs its own manifest, not the one the request named.
        manifestHash: runManifestHash,
        environment: options.environment,
        releaseId: pickedReleaseId,
        preview: options.preview ?? false,
        traceId: options.traceId ?? null,
        ...(options.memory && options.memory.length > 0 ? { memory: options.memory } : {}),
        ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
        ...(capabilityVersionId === null ? {} : { capabilityVersionId }),
        ...(liveSample === null ? {} : { liveSample }),
      },
      inputs: options.inputs,
    });
    return { kind: 'queued', job, pickedReleaseId };
  }

  /**
   * Run one attempt of a queued manifest run and return its trace. Completed
   * nodes of earlier attempts replay from the job's checkpoints. The
   * execution record is written once, by the attempt that ends the run, so a
   * retried attempt leaves no record of its own.
   *
   * @throws ExecutionWorkError when the run failed or was cancelled; it
   *   carries the trace, and says whether a later attempt may succeed.
   */
  async runAttempt(job: ManifestRunJob, context: ExecutionWorkContext): Promise<ExecutionTrace> {
    const { manifestHash, environment, preview, traceId, memory, maxCostUsd, replayOf, capabilityVersionId, liveSample, releaseId } = job.manifestRun;
    const organizationId = job.organizationId;
    const manifest = this.manifests.findByHashInOrg(manifestHash, organizationId);
    if (!manifest) throw new ExecutionWorkError('manifest not found');
    const inputs = z.record(z.string(), z.unknown()).parse(JSON.parse(job.inputJson));
    const runVersionId = capabilityVersionId ?? this.manifests.findCapabilityVersionIdInOrg?.(manifestHash, organizationId) ?? null;
    // Checked again on every attempt, before any trace or model call: a resumed, retried or replayed run
    // starts later than it was admitted, and a check that fails by then must stop it.
    try {
      await this.assertPreconditions(organizationId, runVersionId, job.actorId);
    } catch (error) {
      if (error instanceof PreconditionFailedError) throw new ExecutionWorkError(`PRECONDITION_FAILED: ${error.message}`);
      throw error;
    }
    // Read on every attempt, before any trace or model call, so a secret removed from the vault stops the run.
    let settings: RunSetting[];
    try {
      settings = this.runSettings(organizationId, runVersionId);
    } catch (error) {
      if (error instanceof SettingsMissingError) throw new ExecutionWorkError(`SETTINGS_MISSING: ${error.message}`);
      throw error;
    }
    const recordOf = (trace: ExecutionTrace | null, error: string): ExecutionRecord => ({
      // The version the run was submitted for; only a run that knows none falls back to the manifest's hash.
      capabilityVersionId: runVersionId,
      inputs: JSON.stringify(inputs),
      inputHash: hashInputs(inputs),
      outputs: trace ? JSON.stringify(trace.nodeResults) : '{}',
      model: manifest.model.modelId,
      provider: manifest.model.provider,
      latencyMs: trace?.totalLatencyMs ?? 0,
      costUsd: trace?.totalCost ?? 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: trace?.totalTokens ?? 0,
      error,
      traceId: traceId ?? job.id,
      environment,
    });

    const traceRun = this.traces.startRun({
      organizationId,
      actorId: job.actorId,
      environment,
      name: `${replayOf === undefined ? 'manifest' : 'replay'}:${manifestHash.slice(0, 12)}`,
      model: manifest.model?.modelId ?? null,
      attributes: replayOf === undefined
        ? { manifestHash, route: '/api/executions', executionJobId: job.id, attempt: job.attempts }
        : { manifestHash, route: '/api/executions/:id/replay', replayOf, executionJobId: job.id, attempt: job.attempts },
    });
    const save = (trace: ExecutionTrace | null, error: string): void => {
      const saved = this.saveRecord(traceRun.id, { ...recordOf(trace, error), ...(replayOf === undefined ? {} : { replayOf }) });
      if (replayOf === undefined) return;
      this.replays?.ended({
        organizationId,
        originalExecutionId: replayOf,
        replayExecutionId: isExecutionRecord(saved) ? saved.id : null,
        nodeOutputs: trace ? Object.fromEntries(Object.entries(trace.nodeResults).map(([nodeId, result]) => [nodeId, result.output])) : null,
        error,
      });
    };

    let trace: ExecutionTrace;
    try {
      trace = ExecutionTraceSchema.parse(await this.runner.execute(manifestHash, manifest, {
        executionId: job.id,
        inputs,
        environment,
        organizationId,
        ...(traceId === null ? {} : { traceId }),
        preview,
        ...(memory ? { memory } : {}),
        ...(settings.length > 0 ? { settings } : {}),
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
        signal: context.signal,
        checkpoints: context.checkpoint,
        ...(context.reportSpend ? { onSpend: context.reportSpend } : {}),
        traceRunId: traceRun.id,
        ...withReviewer(this.reviewerFor?.(organizationId, manifestHash)),
        ...withAccess(this.accessFor?.(organizationId, manifestHash) ?? null, this.spendGrant && ((grantId) => this.spendGrant!(organizationId, grantId))),
      }));
    } catch (error) {
      this.traces.finalize(traceRun.id, 'error', { tokens: 0, costUsd: 0 });
      save(null, safeErrorMessage(error));
      if (error instanceof ExecutionTimeoutError) throw new ExecutionWorkError(error.message, false, true);
      throw error;
    }

    this.traces.finalize(traceRun.id, trace.status === 'completed' ? 'success' : 'error', {
      tokens: trace.totalTokens,
      costUsd: trace.totalCost,
    });
    // A paused run has not ended: it leaves no execution record until it resumes and finishes.
    if (trace.pausedFor !== undefined) throw new ExecutionPausedError(trace.pausedFor);
    const retryable = trace.status === 'failed' && trace.retryable === true;
    if (!retryable || job.attempts >= job.maxAttempts) {
      save(trace, trace.error ?? '');
      // The run has ended: a sampled one is now evidence for its canary, scored in the background.
      if (liveSample && releaseId && this.liveScoring && trace.status !== 'cancelled') {
        void this.liveScoring.score({ organizationId, executionJobId: job.id, servedReleaseId: releaseId, sample: liveSample, manifest, inputs, trace });
      }
    }
    if (trace.status === 'completed') return trace;
    throw new ExecutionWorkError(
      trace.error ?? `execution ${trace.status}`,
      retryable,
      trace.timedOut === true,
      trace.retryAfterMs,
      trace,
    );
  }

  /**
   * The settings a run of the version carries; a run of no known version has none.
   *
   * @throws SettingsMissingError when the version was built without a value for one.
   */
  private runSettings(organizationId: string, capabilityVersionId: string | null): RunSetting[] {
    if (!this.settingsOf || capabilityVersionId === null) return [];
    return this.settingsOf(organizationId, capabilityVersionId);
  }

  /** Runs the preconditions of the version's capability; a run of no known version has none. */
  private async assertPreconditions(organizationId: string, capabilityVersionId: string | null, actorId: string | null): Promise<void> {
    if (!this.preconditions || capabilityVersionId === null) return;
    await this.preconditions.assertSatisfied({ organizationId, capabilityVersionId, actorId });
  }

  private saveRecord(traceRunId: string, record: ExecutionRecord & { replayOf?: string }): unknown {
    const saved = this.records.create(record);
    if (this.traces.attachExecution && isExecutionRecord(saved)) this.traces.attachExecution(traceRunId, saved.id);
    return saved;
  }
}

function withReviewer(reviewNode: NodeReviewer | undefined): { reviewNode?: NodeReviewer } {
  return reviewNode ? { reviewNode } : {};
}

/** Spends one call of the organization's grant; false when the grant has no call left to spend. */
export type GrantSpender = (organizationId: string, grantId: string) => boolean;

/**
 * Run options for an intent-built manifest: it may call only the tools a
 * person granted, with no reach and on data no more sensitive than each
 * grant allows, and a call to one still awaiting a decision pauses the run
 * for it. With `spend`, each call the policy allows also spends one call of
 * its grant, and is refused once the grant has none left. A journaled call
 * a resumed run decides again spends again: a grant is overcounted, never
 * undercounted.
 */
export function withAccess(
  access: ManifestToolAccess | null,
  spend?: (grantId: string) => boolean,
): { permissions?: AgentPermissions; awaitingAccess?: readonly string[]; toolAuthorizer?: ToolAuthorizer } {
  if (access === null) return {};
  const dataCeilings: Record<string, DataClass> = {};
  for (const [tool, limit] of Object.entries(access.limits)) {
    if (limit.dataCeiling !== null) dataCeilings[tool] = limit.dataCeiling;
  }
  return {
    permissions: { tools: access.granted, ...NO_REACH, delegation: false, ...(Object.keys(dataCeilings).length > 0 ? { dataCeilings } : {}) },
    awaitingAccess: access.pending,
    ...(spend ? {
      toolAuthorizer: {
        authorize: (toolName: string) => {
          const grantId = access.limits[toolName]?.grantId;
          return grantId !== undefined && spend(grantId);
        },
      },
    } : {}),
  };
}

function isExecutionRecord(value: unknown): value is { id: string } {
  return typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string';
}

function hashInputs(inputs: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}
