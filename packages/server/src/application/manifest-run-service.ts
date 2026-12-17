import { z } from 'zod';
import { isTerminalExecutionState, NotFoundError, type ExecutionState } from '@promptsheon/shared';
import type { ExecutionJob, ManifestRunJob } from '../repos/execution-job.js';

/** Port for the durable queue that runs manifest runs. */
export interface ManifestRunJobs {
  findJob(organizationId: string, id: string): ExecutionJob | null;
  findLatestManifestRunOfActor(organizationId: string, actorId: string, manifestHash: string): ManifestRunJob | null;
  cancelJob(organizationId: string, id: string): ExecutionJob;
}

/** Where a run's events are read back from, on any server. */
export interface ManifestRunEvents {
  /** The data of the run's stored events, oldest first; another organization's run reads as empty. */
  read(organizationId: string, jobId: string): unknown[];
}

/** Where the trace a run recorded is found. */
export interface ManifestRunTraces {
  /** The id of the newest trace run the job recorded, started at or after `since`; null when it recorded none. */
  latestOfJob(organizationId: string, jobId: string, since: string): string | null;
}

/** Only the person who started a run, or an admin, may cancel it. */
export class ManifestRunCancelForbiddenError extends Error {
  constructor() {
    super('only the person who started this run, or an admin, may cancel it');
    this.name = 'ManifestRunCancelForbiddenError';
  }
}

/** Where one node of a run stands. */
export type ManifestRunNodeStatus = 'running' | 'completed' | 'failed' | 'skipped' | 'cancelled';

/** How far a run got: each node it reached, in the order it first reached it. */
export interface ManifestRunProgress {
  nodes: Array<{ nodeId: string; status: ManifestRunNodeStatus }>;
}

/**
 * A manifest run as its job stands: what it runs, who started it, how far it
 * got, and once it ended its trace (or why it has none).
 */
export interface ManifestRunView {
  executionId: string;
  manifestHash: string;
  environment: string;
  /** Whether the run is a preview of a draft, run without an active release. */
  preview: boolean;
  /** The execution the run replays; null for an ordinary run. */
  replayOf: string | null;
  state: ExecutionState;
  /** The person who started it, who may cancel it, as may an admin; null for a run the platform started. */
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  progress: ManifestRunProgress;
  /**
   * The run's trace once it ended with one (completed, or failed with the
   * nodes that failed), as `POST /api/executions` answers it; null otherwise.
   */
  result: Record<string, unknown> | null;
  /** Why a run that failed or timed out ended, in words; null otherwise. */
  error: string | null;
  /**
   * The trace the run recorded, its newest attempt's, once the run ended:
   * where a person opens the run's answer, spans and cost. Null while it is
   * going, and for a run that ended before it recorded one.
   */
  traceRunId: string | null;
}

const NodeEventSchema = z.object({
  kind: z.enum(['node_start', 'node_complete', 'node_failed', 'node_skipped', 'node_cancelled']),
  nodeId: z.string(),
});

const STATUS_OF: Record<z.infer<typeof NodeEventSchema>['kind'], ManifestRunNodeStatus> = {
  node_start: 'running',
  node_complete: 'completed',
  node_failed: 'failed',
  node_skipped: 'skipped',
  node_cancelled: 'cancelled',
};

/** How far a run got, from its stored events: each node's newest status, in the order nodes were first reached. */
export function manifestRunProgressOf(stored: readonly unknown[]): ManifestRunProgress {
  const nodes = new Map<string, ManifestRunNodeStatus>();
  for (const data of stored) {
    const parsed = NodeEventSchema.safeParse(data);
    if (parsed.success) nodes.set(parsed.data.nodeId, STATUS_OF[parsed.data.kind]);
  }
  return { nodes: [...nodes].map(([nodeId, status]) => ({ nodeId, status })) };
}

/**
 * Follows manifest runs after the request that started them: a run's state,
 * progress and trace, the newest run a person started of a manifest, and
 * cancelling a run, which only its starter or an admin may do.
 */
export class ManifestRunService {
  constructor(private readonly deps: { jobs: ManifestRunJobs; events: ManifestRunEvents; traces: ManifestRunTraces }) {}

  /**
   * One run of the organization.
   *
   * @throws NotFoundError when the organization has no such run.
   */
  find(organizationId: string, jobId: string): ManifestRunView {
    return this.viewOf(this.jobOf(organizationId, jobId));
  }

  /** The newest run of `manifestHash` that `actorId` started, replays aside, or null. */
  latestOf(organizationId: string, actorId: string, manifestHash: string): ManifestRunView | null {
    const job = this.deps.jobs.findLatestManifestRunOfActor(organizationId, actorId, manifestHash);
    return job ? this.viewOf(job) : null;
  }

  /**
   * Cancel a run that has not ended, stopping its spending. A run already
   * ended is returned as it is.
   *
   * @throws NotFoundError when the organization has no such run.
   * @throws ManifestRunCancelForbiddenError when the caller neither started the run nor is an admin.
   */
  cancel(organizationId: string, jobId: string, caller: { userId: string; admin: boolean }): ManifestRunView {
    const job = this.jobOf(organizationId, jobId);
    if (isTerminalExecutionState(job.state)) return this.viewOf(job);
    if (!caller.admin && job.actorId !== caller.userId) throw new ManifestRunCancelForbiddenError();
    return this.viewOf(this.deps.jobs.cancelJob(organizationId, jobId));
  }

  /** The run as it stands, for a job known to be a manifest run. */
  viewOf(job: ExecutionJob): ManifestRunView {
    if (job.kind !== 'manifest-run') throw new Error(`execution job ${job.id} is not a manifest run`);
    const { manifestHash, environment, preview, releaseId, replayOf } = job.manifestRun;
    const trace = job.resultJson === null ? null : z.record(z.string(), z.unknown()).safeParse(JSON.parse(job.resultJson));
    return {
      executionId: job.id,
      manifestHash,
      environment,
      preview: preview && releaseId === null,
      replayOf: replayOf ?? null,
      state: job.state,
      startedBy: job.actorId,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      progress: manifestRunProgressOf(this.deps.events.read(job.organizationId, job.id)),
      result: trace?.success ? { ...trace.data, pickedReleaseId: releaseId, preview: preview && releaseId === null } : null,
      error: job.state === 'failed' || job.state === 'timed-out' ? job.error : null,
      // Looked up only once the run ended: a page polls a going run, and its trace is not final until then.
      traceRunId: isTerminalExecutionState(job.state) ? this.deps.traces.latestOfJob(job.organizationId, job.id, job.createdAt) : null,
    };
  }

  private jobOf(organizationId: string, jobId: string): ManifestRunJob {
    const job = this.deps.jobs.findJob(organizationId, jobId);
    // Another organization's job, or another kind of job, reads as missing.
    if (!job || job.kind !== 'manifest-run') throw new NotFoundError('manifest run', jobId);
    return job;
  }
}
