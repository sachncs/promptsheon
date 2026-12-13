import type { AuditChain } from '../audit/chain.js';
import type { ExecutionJob } from '../repos/execution-job.js';
import type { RedTeamFinding } from '../repos/red-team.js';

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

/** An attack that got through an agent's defenses, waiting for a person to acknowledge it. */
export interface RedTeamFindingItem extends Omit<RedTeamFinding, 'status' | 'decidedBy' | 'decidedAt'> {
  kind: 'red-team-finding';
}

/** Anything waiting on a person. */
export type InboxItem = PausedRunItem | RedTeamFindingItem;

/** The red-team findings the inbox shows and settles. */
export interface FindingQueue {
  openFindings(organizationId: string, limit: number): RedTeamFinding[];
  acknowledge(organizationId: string, id: string, userId: string): boolean;
}

/** Raised when an organization has no open finding of an id. */
export class FindingNotOpenError extends Error {
  constructor(id: string) {
    super(`no open red-team finding ${id}`);
    this.name = 'FindingNotOpenError';
  }
}

/** A person's decision on a paused run. */
export type PausedRunDecision = 'resume' | 'cancel';

/** The queue operations the inbox needs. */
export interface PausedRunQueue {
  listPaused(organizationId: string, limit: number): Array<{ job: ExecutionJob; pausedAt: string | null }>;
  decidePaused(organizationId: string, id: string, decision: PausedRunDecision): ExecutionJob;
}

/** Where the inbox records who decided what: a decision and its audit entry commit together. */
export type DecisionAudit = Pick<AuditChain, 'recordChange'>;

/**
 * What waits on a person in an organization: runs a watchdog paused, and
 * attacks that got through an agent's defenses. Every decision is written
 * to the audit chain with who made it.
 */
export class InboxService {
  constructor(private readonly queue: PausedRunQueue, private readonly audit: DecisionAudit, private readonly findings?: FindingQueue) {}

  /** The organization's open items, newest first. */
  list(organizationId: string): InboxItem[] {
    const findings: InboxItem[] = (this.findings?.openFindings(organizationId, MAX_INBOX_ITEMS) ?? [])
      .map(({ status: _status, decidedBy: _decidedBy, decidedAt: _decidedAt, ...finding }) => ({ kind: 'red-team-finding', ...finding }));
    const at = (item: InboxItem): string => (item.kind === 'paused-run' ? item.pausedAt ?? item.createdAt : item.createdAt);
    return [...this.pausedRuns(organizationId), ...findings].sort((left, right) => at(right).localeCompare(at(left))).slice(0, MAX_INBOX_ITEMS);
  }

  /**
   * Acknowledge an open red-team finding of the organization and audit it.
   *
   * @throws FindingNotOpenError when the organization has no open finding of that id.
   */
  acknowledgeFinding(organizationId: string, id: string, userId: string): void {
    const acknowledged = this.audit.recordChange(
      () => this.findings?.acknowledge(organizationId, id, userId) ?? false,
      (done) => (done
        ? { userId, action: 'red-team.finding.acknowledged', resource: 'red-team finding', details: JSON.stringify({ organizationId }), resourceKind: 'red-team-finding', resourceId: id, organizationId }
        : null),
    );
    if (!acknowledged) throw new FindingNotOpenError(id);
  }

  private pausedRuns(organizationId: string): PausedRunItem[] {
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
    // A paused run has no work in flight, so settling it only writes rows; the
    // decision and its audit entry commit together, and a refused one leaves the run paused.
    return this.audit.recordChange(
      () => this.queue.decidePaused(organizationId, id, decision),
      (job) => ({
        userId,
        action: decision === 'resume' ? 'execution.resumed' : 'execution.cancelled',
        resource: 'execution job',
        details: JSON.stringify({ organizationId, decision, state: job.state }),
        resourceKind: 'execution-job',
        resourceId: id,
        organizationId,
      }),
    );
  }
}
