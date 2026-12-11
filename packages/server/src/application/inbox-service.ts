import type { ExecutionJob } from '../repos/execution-job.js';

/** Most inbox items one read returns. */
export const MAX_INBOX_ITEMS = 200;

/** A run a watchdog paused, waiting for a person to resume or cancel it. */
export interface PausedRunItem {
  kind: 'paused-run';
  id: string;
  jobKind: ExecutionJob['kind'];
  /** Why the run paused, as the watchdog put it. */
  reason: string;
  pausedAt: string | null;
  createdAt: string;
  /** The manifest of a manifest run or an evolution; null for a workspace job. */
  manifestHash: string | null;
  workspaceId: string | null;
  agentHash: string | null;
}

/** A person's decision on a paused run. */
export type PausedRunDecision = 'resume' | 'cancel';

/** The queue operations the inbox needs. */
export interface PausedRunQueue {
  listPaused(organizationId: string, limit: number): Array<{ job: ExecutionJob; pausedAt: string | null }>;
  decidePaused(organizationId: string, id: string, decision: PausedRunDecision): ExecutionJob;
}

/** Where the inbox records who decided what. */
export interface DecisionAudit {
  append(entry: { userId: string; action: string; resource: string; details: string; resourceKind: string; resourceId: string }): unknown;
}

/**
 * What waits on a person in an organization: runs a watchdog paused. Every
 * decision is written to the audit chain with who made it.
 */
export class InboxService {
  constructor(private readonly queue: PausedRunQueue, private readonly audit: DecisionAudit) {}

  /** The organization's open items, most recently paused first. */
  list(organizationId: string): PausedRunItem[] {
    return this.queue.listPaused(organizationId, MAX_INBOX_ITEMS).map(({ job, pausedAt }) => ({
      kind: 'paused-run',
      id: job.id,
      jobKind: job.kind,
      reason: job.error ?? 'paused for review',
      pausedAt,
      createdAt: job.createdAt,
      manifestHash: job.manifestRun?.manifestHash ?? job.goalEvolution?.manifestHash ?? null,
      workspaceId: job.workspaceId,
      agentHash: job.agentHash,
    }));
  }

  /**
   * Settle a paused run of the organization and audit the decision.
   *
   * @throws NotFoundError when the organization has no such run.
   * @throws ExecutionNotPausedError (409) when the run is no longer paused.
   */
  decide(organizationId: string, id: string, decision: PausedRunDecision, userId: string): ExecutionJob {
    const job = this.queue.decidePaused(organizationId, id, decision);
    this.audit.append({
      userId,
      action: decision === 'resume' ? 'execution.resumed' : 'execution.cancelled',
      resource: 'execution job',
      details: JSON.stringify({ organizationId, decision, state: job.state }),
      resourceKind: 'execution-job',
      resourceId: id,
    });
    return job;
  }
}
