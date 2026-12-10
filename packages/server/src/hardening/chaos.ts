/**
 * ChaosConfig — process-local failure-injection registry for chaos
 * testing of node-level resilience.
 *
 * Injections are owned by an organization: an organization's admin can only
 * fail its own runs, even when another tenant's manifest uses the same node id.
 *
 * Usage:
 *   const chaos = new ChaosConfig();
 *   chaos.inject('org-1', 'node-a', { kind: 'timeout', delayMs: 5000 });
 *   chaos.shouldFail('node-a', 'org-1');  // → FailureSpec
 *   chaos.clear('org-1', 'node-a');
 *
 * `ManifestGraphExecutor` (see `agents/executor/executor.ts`) consults
 * `shouldFail` before invoking each node; this class is the state owner.
 */

type FailureKind = 'timeout' | 'crash' | 'rate-limit';

/** A failure to inject for a node: its kind, message, optional delay and how many times it fires. */
export interface FailureSpec {
  kind: FailureKind;
  /** Human-readable error message (used for crash + rate-limit). */
  message?: string;
  /** Artificial delay in milliseconds (used for timeout). */
  delayMs?: number;
  /** Number of times this injection should fire before auto-clearing. */
  hitCount?: number;
}

type ActiveFailure = FailureSpec & { hits: number };

function specOf(failure: ActiveFailure): FailureSpec {
  return { kind: failure.kind, message: failure.message, delayMs: failure.delayMs, hitCount: failure.hitCount };
}

/**
 * Registry of injected failures keyed by organization and node id, consumed
 * by the executor to test resilience. Empty by default, which injects nothing.
 */
export class ChaosConfig {
  private readonly failuresByOrganization = new Map<string, Map<string, ActiveFailure>>();

  /**
   * Inject a failure for a node of one organization. Replaces any prior
   * injection for the same node in that organization.
   */
  inject(organizationId: string, nodeId: string, spec: FailureSpec): void {
    const failures = this.failuresByOrganization.get(organizationId) ?? new Map<string, ActiveFailure>();
    failures.set(nodeId, { ...spec, hits: 0 });
    this.failuresByOrganization.set(organizationId, failures);
  }

  /** Remove an organization's injection for a node. Returns false when none exists. */
  clear(organizationId: string, nodeId: string): boolean {
    const failures = this.failuresByOrganization.get(organizationId);
    if (!failures?.delete(nodeId)) return false;
    if (failures.size === 0) this.failuresByOrganization.delete(organizationId);
    return true;
  }

  /**
   * Returns the failure to inject into `nodeId` for a run owned by
   * `organizationId`, or `null`. A run without an organization never fails.
   * When `hitCount` is set, the spec fires exactly that many times; the next
   * call returns `null` and auto-clears the injection.
   */
  shouldFail(nodeId: string, organizationId?: string): FailureSpec | null {
    if (organizationId === undefined) return null;
    const failure = this.failuresByOrganization.get(organizationId)?.get(nodeId);
    if (!failure) return null;
    failure.hits += 1;
    if (failure.hitCount !== undefined && failure.hits > failure.hitCount) {
      this.clear(organizationId, nodeId);
      return null;
    }
    return specOf(failure);
  }

  /** List an organization's active injections. */
  list(organizationId: string): Array<{ nodeId: string; spec: FailureSpec }> {
    const failures = this.failuresByOrganization.get(organizationId) ?? new Map<string, ActiveFailure>();
    return Array.from(failures.entries(), ([nodeId, failure]) => ({ nodeId, spec: specOf(failure) }));
  }
}

/**
 * Thrown by the executor when a chaos-injected failure fires. Carries
 * the injected spec for the route layer to surface in the SSE error
 * stream.
 */
export class ChaosFailureError extends Error {
  constructor(public readonly nodeId: string, public readonly spec: FailureSpec) {
    super(`chaos: ${spec.kind} on node ${nodeId}${spec.message ? ': ' + spec.message : ''}`);
    this.name = 'ChaosFailureError';
  }
}
