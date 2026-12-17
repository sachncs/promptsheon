import type { Precondition, PreconditionCheckResult } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import type { CommandRunner } from '../preconditions/command-runner.js';
import type { ExecutableAllowList } from '../preconditions/executables.js';

/**
 * How long a check's result is reused for the same precondition, unedited:
 * the run admitted by the request and its first attempt on a worker then
 * spawn the program once, and a burst of invocations spawns it once per
 * window rather than once per call. An edit starts a fresh check at once.
 */
export const PRECONDITION_RESULT_TTL_MS = 15_000;

/**
 * What a refusal by a precondition says, as plain data: in a 409's error
 * envelope, an SSE error event or a refused start's result alike, it names
 * the precondition and how its check ended.
 */
export interface PreconditionRefusal {
  code: 'PRECONDITION_FAILED';
  message: string;
  precondition: { id: string; name: string; outcome: PreconditionCheckResult['outcome']; checkedAt: string };
}

/** An invocation refused because a precondition of its capability did not pass. */
export class PreconditionFailedError extends Error {
  constructor(
    readonly precondition: { id: string; name: string },
    readonly check: PreconditionCheckResult,
  ) {
    super(`precondition "${precondition.name}" ${check.outcome === 'refused' ? 'was refused' : 'did not pass'}: ${check.detail}`);
    this.name = 'PreconditionFailedError';
  }

  /** The refusal this error stands for, as callers are answered with it. */
  refusal(): PreconditionRefusal {
    return {
      code: 'PRECONDITION_FAILED',
      message: this.message,
      precondition: { ...this.precondition, outcome: this.check.outcome, checkedAt: this.check.checkedAt },
    };
  }
}

/**
 * What an invocation's preconditions are checked for: the capability version
 * it runs, or the capability itself when the work (a red-team campaign, a
 * self-evolve cycle, an executed suite run) names no one version, and who asked.
 */
export type PreconditionCheckRequest = {
  organizationId: string;
  /** The person who started the invocation, for the audit entry; null for the platform. */
  actorId: string | null;
} & ({ capabilityVersionId: string } | { capabilityId: string });

/** Port the execution use cases call before an invocation starts. */
export interface PreconditionCheck {
  /**
   * Resolves when every enabled precondition of the version's capability
   * passes; spends no model tokens either way.
   *
   * @throws PreconditionFailedError naming the first that did not pass
   */
  assertSatisfied(request: PreconditionCheckRequest): Promise<void>;
}

/** The preconditions the gate reads and the results it writes. */
export interface PreconditionGateStore {
  findEnabledForCapabilityVersionInOrg(capabilityVersionId: string, organizationId: string): Precondition[];
  findEnabledForCapabilityInOrg(capabilityId: string, organizationId: string): Precondition[];
  recordCheckInOrg(id: string, organizationId: string, check: PreconditionCheckResult): void;
}

/** What {@link PreconditionGate} is built from. */
export interface PreconditionGateDeps {
  store: PreconditionGateStore;
  audit: Pick<AuditChain, 'recordChange'>;
  run: CommandRunner;
  executables: ExecutableAllowList;
  /** Defaults to {@link PRECONDITION_RESULT_TTL_MS}. */
  resultTtlMs?: number;
  now?: () => number;
}

/**
 * Runs a capability's enabled preconditions before an invocation, one at a
 * time in the order they were added, and refuses the invocation at the first
 * that does not pass. A program the operator did not allow is refused without
 * running, which is every program until the operator lists some. Each check
 * that runs (or is refused) is stored as the precondition's last check and
 * appended to the audit chain in one transaction; a result reused within
 * {@link PRECONDITION_RESULT_TTL_MS} is neither run nor recorded again.
 * Concurrent invocations share one run of the same check.
 */
export class PreconditionGate implements PreconditionCheck {
  /** Results and checks in flight, keyed by precondition and its last edit; owned by this gate, never shared. */
  private readonly results = new Map<string, { expiresAt: number; result: Promise<PreconditionCheckResult> }>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: PreconditionGateDeps) {
    this.ttlMs = deps.resultTtlMs ?? PRECONDITION_RESULT_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  async assertSatisfied(request: PreconditionCheckRequest): Promise<void> {
    const preconditions = 'capabilityVersionId' in request
      ? this.deps.store.findEnabledForCapabilityVersionInOrg(request.capabilityVersionId, request.organizationId)
      : this.deps.store.findEnabledForCapabilityInOrg(request.capabilityId, request.organizationId);
    for (const precondition of preconditions) {
      const check = await this.checkOf(precondition, request);
      if (check.outcome !== 'passed') throw new PreconditionFailedError({ id: precondition.id, name: precondition.name }, check);
    }
  }

  private checkOf(precondition: Precondition, request: PreconditionCheckRequest): Promise<PreconditionCheckResult> {
    const now = this.now();
    this.forgetExpired(now);
    const key = `${precondition.id}@${precondition.updatedAt ?? precondition.createdAt}`;
    const cached = this.results.get(key);
    if (cached) return cached.result;
    const result = this.runAndRecord(precondition, request);
    this.results.set(key, { expiresAt: now + this.ttlMs, result });
    // A check that threw (a write refused, say) is not reused: the next invocation tries again.
    result.catch(() => this.results.delete(key));
    return result;
  }

  private forgetExpired(now: number): void {
    for (const [key, entry] of this.results) {
      if (entry.expiresAt <= now) this.results.delete(key);
    }
  }

  private async runAndRecord(precondition: Precondition, request: PreconditionCheckRequest): Promise<PreconditionCheckResult> {
    const check = await this.evaluate(precondition);
    this.deps.audit.recordChange(
      () => this.deps.store.recordCheckInOrg(precondition.id, request.organizationId, check),
      () => ({
        userId: request.actorId ?? 'system',
        action: 'precondition.check',
        resource: 'precondition',
        details: JSON.stringify({
          id: precondition.id,
          capabilityId: precondition.capabilityId,
          capabilityVersionId: 'capabilityVersionId' in request ? request.capabilityVersionId : null,
          argv: precondition.argv,
          outcome: check.outcome,
          exitCode: check.exitCode,
          durationMs: check.durationMs,
          detail: check.detail,
        }),
        resourceKind: 'precondition',
        resourceId: precondition.id,
        organizationId: request.organizationId,
      }),
    );
    return check;
  }

  private async evaluate(precondition: Precondition): Promise<PreconditionCheckResult> {
    const checkedAt = new Date(this.now()).toISOString();
    const program = precondition.argv[0];
    if (program === undefined) {
      return { outcome: 'refused', checkedAt, detail: 'it has no argv to run; an admin must give it one', exitCode: null, durationMs: null };
    }
    const refusal = this.deps.executables.refusalOf(program);
    if (refusal !== null) return { outcome: 'refused', checkedAt, detail: refusal, exitCode: null, durationMs: null };
    const ran = await this.deps.run(precondition.argv, { timeoutMs: precondition.timeoutSec * 1000 });
    const detail = ran.outcome === 'passed' || ran.outputExcerpt === '' ? ran.detail : `${ran.detail}; output ends: ${ran.outputExcerpt}`;
    return { outcome: ran.outcome, checkedAt, detail, exitCode: ran.exitCode, durationMs: ran.durationMs };
  }
}
