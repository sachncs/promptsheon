import { ManifestSchema, type AppConfig, type Capability, type Manifest, type Release } from '@promptsheon/shared';
import { MAX_DATASET_CASES, type EvolutionOptions, type EvolutionResult } from '../agents/evolution/goal-evolver.js';
import type { DecisionStore } from '../repos/decisions.js';
import { computeManifestHashFromJson, computeManifestHash } from '../repos/manifest.js';
import { describeRefusal, type AutonomyGovernor } from './autonomy-governor.js';
import { mayCancel, type EvalRunCanceller } from './background-eval-runs.js';
import {
  SelfEvolveCycleInProgressError,
  type SelfEvolveCycle,
  type SelfEvolveCycleOutcome,
  type SelfEvolveCycleRepo,
  type SelfEvolveTrigger,
} from '../repos/self-evolve-cycle.js';
import { PreconditionFailedError, type PreconditionCheck, type PreconditionRefusal } from './precondition-gate.js';

/** Iterations per cycle: the baseline assessment plus up to two candidate revisions. */
const CYCLE_MAX_ITERATIONS = 3;
/** Spend allowed per cycle when the configuration does not set one. */
const DEFAULT_CYCLE_BUDGET_USD = 1;
/** Environment a capability evolves against when it names none. */
const DEFAULT_TARGET_ENVIRONMENT = 'prod';
/** Action of the decision the platform records when it starts a cycle on its own. */
const CYCLE_STARTED_ACTION = 'self-evolve.started';
/** A capability's newest decisions searched for the one that started an interrupted cycle. */
const DECISION_LOOKBACK = 50;
/** Action of the decision a person's cancel of a cycle they started is recorded as. */
const CYCLE_CANCELLED_ACTION = 'self-evolve.cancelled';

/** Why a cycle was not started. Each maps to one HTTP error in the routes. */
export type SelfEvolveRefusal =
  | { kind: 'not_found' }
  | { kind: 'disabled'; reason: string }
  | { kind: 'in_progress' }
  | { kind: 'cooldown'; retryAfterSec: number }
  | { kind: 'revision_limit'; limit: number }
  | { kind: 'no_active_release'; environment: string }
  | { kind: 'dataset_missing'; datasetId: string }
  | { kind: 'invalid_manifest'; reason: string }
  /** The organization's autonomy settings do not let the platform start this cycle on its own now. */
  | { kind: 'autonomy'; reason: string }
  /** A precondition of the capability did not pass: which one, and how its check ended. */
  | { kind: 'precondition_failed'; refusal: PreconditionRefusal };

/** What a trigger may add to a cycle beyond the capability's own settings. */
export interface SelfEvolveStartOptions {
  /** The member who starts the cycle, who may cancel it as an admin may; absent when the platform starts it. */
  startedBy?: string;
  /**
   * Datasets of the capability scored alongside its own evaluation datasets,
   * such as the cases the observer mined from recent failures. Each must be
   * the organization's.
   */
  extraDatasetIds?: readonly string[];
}

/** Result of asking for a cycle. */
export type SelfEvolveStartResult =
  | { ok: true; cycle: SelfEvolveCycle }
  | { ok: false; refusal: SelfEvolveRefusal };

/** What the UI shows for a capability's self-evolve loop. */
export interface SelfEvolveState {
  /** Whether both the server and the capability allow cycles. */
  enabled: boolean;
  /** `idle` before the first cycle, otherwise the latest cycle's status. */
  status: 'idle' | SelfEvolveCycle['status'];
  /** Finished cycles, of any outcome. */
  cycleCount: number;
  /** Baseline score of the active release measured by the latest cycle. */
  lastEvalScore?: number;
  /** Candidate manifest filed by the latest cycle, when it proposed one. */
  lastRevisionHash?: string;
  lastProposalId?: string;
  lastError?: string;
  /** Epoch ms after which the cooldown allows another cycle. */
  nextEligibleAt?: number;
  lastCycle?: SelfEvolveCycle;
}

/** The parts of the goal evolver a cycle uses. */
export interface CycleEvolver {
  evolve(manifestHash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult>;
}

/** Structured logger the service reports background outcomes through. */
export interface SelfEvolveLogger {
  info(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

/** How often a running cycle records that its process is alive. */
export const SELF_EVOLVE_HEARTBEAT_MS = 15_000;

/**
 * How often the server running a cycle reads whether someone asked to
 * cancel it, so a cancel made on any server stops the cycle within about
 * this long. A read, not a write, so it runs far more often than the heartbeat.
 */
export const SELF_EVOLVE_CANCEL_CHECK_MS = 1_000;

/**
 * Age of the last heartbeat after which a running cycle is taken to be
 * interrupted: four missed beats, so a briefly blocked event loop is not
 * mistaken for a stopped server.
 */
export const SELF_EVOLVE_STALE_AFTER_MS = 4 * SELF_EVOLVE_HEARTBEAT_MS;

/** The error of a cycle cut short because its server stopped. */
export const SELF_EVOLVE_STOPPED_ERROR = 'interrupted: the server running it stopped';

/** Raised when a member who neither started a cycle nor is an admin tries to cancel it. */
export class SelfEvolveCancelForbiddenError extends Error {
  constructor(readonly cycleId: string) {
    super(`only the member who started self-evolve cycle ${cycleId}, or an admin, may cancel it`);
    this.name = 'SelfEvolveCancelForbiddenError';
  }
}

/** Collaborators of {@link SelfEvolveService}. */
export interface SelfEvolveServiceDeps {
  config: Pick<AppConfig, 'selfEvolve'>;
  capabilities: { findByIdInOrg(id: string, organizationId: string): Capability | null };
  releases: { findActiveByCapabilityAndEnv(capabilityId: string, environment: string): Release[] };
  datasets: { findByIdInOrg(id: string, organizationId: string): unknown; findCasesInOrg(id: string, organizationId: string): readonly unknown[] | null };
  cycles: SelfEvolveCycleRepo;
  evolver: CycleEvolver;
  logger: SelfEvolveLogger;
  /**
   * Governs cycles the platform starts on its own (on a regression or a
   * schedule): each needs the organization's autonomy level, caps and kill
   * switch to allow it, and is recorded as a decision. A cycle a person
   * starts is not the platform's action and is not governed.
   */
  governor?: Pick<AutonomyGovernor, 'permit' | 'recordPlatform' | 'complete' | 'settle' | 'recordPerson'>;
  /**
   * Where the decisions of governed cycles are found again, so a cycle whose
   * server stopped has its decision completed by {@link SelfEvolveService.reconcileInterrupted}.
   */
  decisions?: Pick<DecisionStore, 'list'>;
  /**
   * What each cycle's evolver searches beyond prompt revisions: model tiers
   * and unused tools of the weakest node. Prompt revisions only when absent.
   */
  search?: Pick<EvolutionOptions, 'mutationKinds' | 'modelTiers'>;
  /** Clock in epoch milliseconds; injectable for deterministic tests. */
  now?: () => number;
  /** How often a running cycle reads whether it was cancelled; {@link SELF_EVOLVE_CANCEL_CHECK_MS} by default. */
  cancelCheckMs?: number;
  /** Runs the preconditions of the capability before a cycle starts; without it none are checked. */
  preconditions?: PreconditionCheck;
}

/**
 * Runs self-evolve cycles for capabilities.
 *
 * A cycle measures the capability's active release in its target
 * environment against the capability's dataset and minimum score. If the
 * release falls short, the goal evolver revises the weakest node, and a
 * revision that beats the release on held-out cases is filed as a mutation
 * proposal. Nothing is activated: a proposal still needs an independent
 * evaluation, approval and the release gate, exactly like a human edit.
 *
 * Guards, checked before any spend: the server and capability switches,
 * one running cycle per capability (enforced by the database), the
 * capability cooldown, the capability's revision limit per release, and the
 * capability's preconditions.
 * Each cycle is capped by `selfEvolve.cycleBudgetUsd`.
 */
export class SelfEvolveService {
  private readonly inFlight = new Set<Promise<void>>();
  /** Aborts every running cycle when the service stops. */
  private readonly stopping = new AbortController();
  /** Aborts one cycle running here when it is cancelled, by id. */
  private readonly cancels = new Map<string, AbortController>();
  private readonly now: () => number;

  constructor(private readonly deps: SelfEvolveServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Starts a cycle in the background and returns it in `running` state, or
   * says why it cannot start. Never throws for an expected refusal, a
   * precondition that did not pass among them.
   */
  async start(capabilityId: string, organizationId: string, trigger: SelfEvolveTrigger, startOptions: SelfEvolveStartOptions = {}): Promise<SelfEvolveStartResult> {
    const capability = this.deps.capabilities.findByIdInOrg(capabilityId, organizationId);
    if (!capability) return refuse({ kind: 'not_found' });
    if (!this.deps.config.selfEvolve.enabled || this.stopping.signal.aborted) {
      return refuse({ kind: 'disabled', reason: 'Self-evolve is switched off on this server; set PROMPTSHEON_SELF_EVOLVE_ENABLED=true to allow cycles' });
    }
    if (!capability.selfEvolveEnabled) {
      return refuse({ kind: 'disabled', reason: 'Self-evolve is not enabled for this capability' });
    }

    const latest = this.deps.cycles.latest(capabilityId, organizationId);
    if (latest?.status === 'running') return refuse({ kind: 'in_progress' });
    const nextEligibleAt = this.nextEligibleAt(capability, latest);
    if (nextEligibleAt !== undefined && nextEligibleAt > this.now()) {
      return refuse({ kind: 'cooldown', retryAfterSec: Math.ceil((nextEligibleAt - this.now()) / 1000) });
    }

    const environment = targetEnvironment(capability);
    const release = newestActive(this.deps.releases.findActiveByCapabilityAndEnv(capabilityId, environment));
    if (!release) return refuse({ kind: 'no_active_release', environment });

    const proposed = this.deps.cycles.countProposedForRelease(capabilityId, organizationId, release.id);
    if (proposed >= capability.selfEvolveMaxRevisions) {
      return refuse({ kind: 'revision_limit', limit: capability.selfEvolveMaxRevisions });
    }

    const datasetId = capability.selfEvolveDatasetId;
    const extraDatasetIds = startOptions.extraDatasetIds ?? [];
    for (const required of datasetId ? [datasetId, ...extraDatasetIds] : extraDatasetIds) {
      if (!this.deps.datasets.findByIdInOrg(required, organizationId)) return refuse({ kind: 'dataset_missing', datasetId: required });
    }

    const prepared = prepareManifest(release, capabilityId);
    if (!prepared.ok) return refuse({ kind: 'invalid_manifest', reason: prepared.reason });
    // Without a dataset of its own or an extra one, the evolver reads the manifest's datasets itself.
    const caseCount = (id: string) => this.deps.datasets.findCasesInOrg(id, organizationId)?.length ?? 0;
    const chosen = datasetId || extraDatasetIds.length > 0
      ? evaluationDatasets(datasetId ? [datasetId] : prepared.manifest.evaluation.datasets, extraDatasetIds, caseCount)
      : undefined;
    const datasetIds = chosen?.datasetIds;

    try {
      await this.deps.preconditions?.assertSatisfied({ organizationId, capabilityId, actorId: startOptions.startedBy ?? null });
    } catch (error) {
      if (error instanceof PreconditionFailedError) return refuse({ kind: 'precondition_failed', refusal: error.refusal() });
      throw error;
    }

    const budgetUsd = this.deps.config.selfEvolve.cycleBudgetUsd ?? DEFAULT_CYCLE_BUDGET_USD;
    const governor = trigger === 'manual' ? undefined : this.deps.governor;
    if (governor) {
      const permit = governor.permit(organizationId, 'evolve', budgetUsd);
      if (!permit.ok) return refuse({ kind: 'autonomy', reason: describeRefusal(permit.refusal) });
    }

    let cycle: SelfEvolveCycle;
    try {
      cycle = this.deps.cycles.start({
        organizationId, capabilityId, trigger, releaseId: release.id, sourceHash: prepared.sourceHash, startedBy: startOptions.startedBy ?? null,
      });
    } catch (error) {
      if (error instanceof SelfEvolveCycleInProgressError) return refuse({ kind: 'in_progress' });
      throw error;
    }

    // The cycle's whole budget is reserved against the daily cap until it ends and its real cost is known.
    const decision = governor?.recordPlatform(organizationId, {
      actorId: 'self-evolve', action: CYCLE_STARTED_ACTION, subjectKind: 'capability', subjectId: capabilityId,
      reason: startReason(trigger, capability.selfEvolveMinScore),
      evidence: { cycleId: cycle.id, releaseId: release.id, trigger, budgetUsd, ...(chosen && chosen.leftOut.length > 0 ? { datasetsLeftOut: chosen.leftOut } : {}) }, costUsd: budgetUsd,
    });
    const options: EvolutionOptions = {
      maxIterations: CYCLE_MAX_ITERATIONS,
      cooldownMs: 0,
      costBudget: budgetUsd,
      organizationId,
      passThreshold: capability.selfEvolveMinScore,
      ...(datasetIds ? { datasetIds } : {}),
      ...(this.deps.search?.mutationKinds ? { mutationKinds: this.deps.search.mutationKinds } : {}),
      ...(this.deps.search?.modelTiers ? { modelTiers: this.deps.search.modelTiers } : {}),
    };
    this.track(this.run(cycle, prepared.hash, prepared.manifest, options, decision?.id));
    return { ok: true, cycle };
  }

  /**
   * Cancels the organization's running cycle of a capability, for the member
   * who started it or an admin; a cycle the platform started only an admin
   * may cancel. The cancel is written to the cycle, so whichever server runs
   * it stops spending within {@link SELF_EVOLVE_CANCEL_CHECK_MS} (at once when
   * it runs here) and ends it `cancelled`, recording what it spent as a
   * decision. A cycle already ended is returned as it is; null when the
   * capability has no such cycle.
   *
   * @throws SelfEvolveCancelForbiddenError when `canceller` may not cancel it.
   */
  cancel(organizationId: string, capabilityId: string, cycleId: string, canceller: EvalRunCanceller): SelfEvolveCycle | null {
    const cycle = this.deps.cycles.findInOrg(cycleId, organizationId);
    if (!cycle || cycle.capabilityId !== capabilityId) return null;
    if (cycle.status !== 'running') return cycle;
    if (!mayCancel(canceller, cycle.startedBy)) throw new SelfEvolveCancelForbiddenError(cycleId);
    const requested = this.deps.cycles.requestCancel(cycleId, organizationId, canceller.userId);
    this.cancels.get(cycleId)?.abort();
    // Null when it ended between the read and the request: it is returned as it ended.
    return requested ?? this.deps.cycles.findInOrg(cycleId, organizationId);
  }

  /** The capability's loop state, or null when it is not visible to the organization. */
  state(capabilityId: string, organizationId: string): SelfEvolveState | null {
    const capability = this.deps.capabilities.findByIdInOrg(capabilityId, organizationId);
    if (!capability) return null;
    const latest = this.deps.cycles.latest(capabilityId, organizationId);
    const nextEligibleAt = this.nextEligibleAt(capability, latest);
    return {
      enabled: this.deps.config.selfEvolve.enabled && capability.selfEvolveEnabled,
      status: latest?.status ?? 'idle',
      cycleCount: this.deps.cycles.countFinished(capabilityId, organizationId),
      ...(latest?.baselineScore != null ? { lastEvalScore: latest.baselineScore } : {}),
      ...(latest?.candidateHash ? { lastRevisionHash: latest.candidateHash } : {}),
      ...(latest?.proposalId ? { lastProposalId: latest.proposalId } : {}),
      ...(latest?.error ? { lastError: latest.error } : {}),
      ...(nextEligibleAt !== undefined && nextEligibleAt > this.now() ? { nextEligibleAt } : {}),
      ...(latest ? { lastCycle: latest } : {}),
    };
  }

  /** Recent cycles of a capability, newest first; null when the capability is not visible. */
  history(capabilityId: string, organizationId: string, limit: number): SelfEvolveCycle[] | null {
    if (!this.deps.capabilities.findByIdInOrg(capabilityId, organizationId)) return null;
    return this.deps.cycles.list(capabilityId, organizationId, limit);
  }

  /**
   * Fails every running cycle whose server stopped beating for
   * `staleAfterMs`, and completes the decision of each one the platform
   * started as failed. What such a cycle spent before its server stopped is
   * unknown, so its decision keeps the budget it reserved.
   *
   * @returns the cycles reconciled.
   */
  reconcileInterrupted(staleAfterMs: number): SelfEvolveCycle[] {
    const interrupted = this.deps.cycles.failInterrupted(staleAfterMs);
    const { governor, decisions } = this.deps;
    if (!governor || !decisions) return interrupted;
    for (const cycle of interrupted) {
      const decision = decisions.list(cycle.organizationId, { subjectKind: 'capability', subjectId: cycle.capabilityId, limit: DECISION_LOOKBACK })
        .find((candidate) => candidate.actorKind === 'platform' && candidate.action === CYCLE_STARTED_ACTION
          && candidate.evidence['cycleId'] === cycle.id && candidate.evidence['outcome'] === undefined);
      if (!decision) continue;
      try {
        const result = { succeeded: false, costUsd: decision.costUsd, outcome: { status: cycle.status, error: cycle.error ?? SELF_EVOLVE_STOPPED_ERROR } };
        // A cancel is a person's choice, not a failure of the platform's, so it starts no backoff.
        if (cycle.status === 'cancelled') governor.settle(cycle.organizationId, decision.id, result);
        else governor.complete(cycle.organizationId, decision.id, result);
      } catch (error) {
        this.deps.logger.error({ err: error, cycleId: cycle.id, decisionId: decision.id }, 'interrupted self-evolve decision could not be completed');
      }
    }
    return interrupted;
  }

  /** Resolves once every cycle started so far has finished. Used by tests. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /**
   * Stops the service before its database closes: refuses new cycles, aborts
   * running ones, and resolves once each has recorded its outcome (an
   * interrupted cycle is recorded as failed).
   */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.idle();
  }

  private nextEligibleAt(capability: Capability, latest: SelfEvolveCycle | null): number | undefined {
    if (!latest?.finishedAt) return undefined;
    return latest.finishedAt + capability.selfEvolveCooldownSec * 1000;
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  private async run(cycle: SelfEvolveCycle, hash: string, manifest: Manifest, options: EvolutionOptions, decisionId?: string): Promise<void> {
    let outcome: SelfEvolveCycleOutcome;
    const cancel = new AbortController();
    this.cancels.set(cycle.id, cancel);
    const heartbeat = setInterval(() => {
      try {
        // A cycle that no longer runs was ended elsewhere (reconciled as interrupted): it stops spending.
        if (!this.deps.cycles.heartbeat(cycle.id)) cancel.abort();
      } catch (error) {
        this.deps.logger.error({ err: error, cycleId: cycle.id }, 'self-evolve cycle heartbeat could not be recorded');
      }
    }, SELF_EVOLVE_HEARTBEAT_MS);
    heartbeat.unref();
    // A cancel made on another server is written to the cycle; reading it often stops the cycle promptly.
    const cancelCheck = setInterval(() => {
      try {
        if (this.deps.cycles.stopReason(cycle.id) !== null) cancel.abort();
      } catch (error) {
        this.deps.logger.error({ err: error, cycleId: cycle.id }, 'self-evolve cycle cancel check failed');
      }
    }, this.deps.cancelCheckMs ?? SELF_EVOLVE_CANCEL_CHECK_MS);
    cancelCheck.unref();
    let spentUsd: number | undefined;
    try {
      const result = await this.deps.evolver.evolve(hash, manifest, { ...options, signal: AbortSignal.any([this.stopping.signal, cancel.signal]) });
      spentUsd = result.totalCost;
      outcome = toOutcome(result);
    } catch (error) {
      outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearInterval(heartbeat);
      clearInterval(cancelCheck);
      this.cancels.delete(cycle.id);
    }
    // A cycle a person cancelled ends cancelled, with what it spent until it stopped.
    const stop = cancel.signal.aborted ? this.stopReasonOf(cycle.id) : null;
    if (stop?.kind === 'cancel-requested') {
      outcome = { ...outcome, status: 'cancelled', costUsd: spentUsd ?? 0, error: `cancelled by ${stop.requestedBy}`, candidateHash: null, proposalId: null };
    } else if (outcome.status === 'failed' && this.stopping.signal.aborted) {
      // A cycle the stop cut short says so, whatever its last execution failed with.
      outcome = { ...outcome, error: SELF_EVOLVE_STOPPED_ERROR };
    }
    let reconciled = false;
    try {
      reconciled = this.deps.cycles.finish(cycle.id, outcome) === null;
      const details = { cycleId: cycle.id, capabilityId: cycle.capabilityId, organizationId: cycle.organizationId, trigger: cycle.trigger, ...outcome };
      if (outcome.status === 'failed') this.deps.logger.error(details, 'self-evolve cycle failed');
      else this.deps.logger.info(details, 'self-evolve cycle finished');
    } catch (error) {
      this.deps.logger.error({ err: error, cycleId: cycle.id }, 'self-evolve cycle outcome could not be recorded');
    }
    // A cycle no longer running was reconciled as interrupted, and its decision completed with it.
    if (reconciled || !this.deps.governor) return;
    if (outcome.status === 'cancelled' && stop?.kind === 'cancel-requested') {
      this.recordCancel(cycle, outcome.costUsd ?? 0, stop.requestedBy, decisionId);
      return;
    }
    if (decisionId === undefined) return;
    try {
      this.deps.governor.complete(cycle.organizationId, decisionId, {
        succeeded: outcome.status !== 'failed',
        costUsd: outcome.costUsd ?? 0,
        outcome: { status: outcome.status, ...(outcome.status === 'proposed' ? { proposalId: outcome.proposalId } : {}), ...('error' in outcome && outcome.error ? { error: outcome.error } : {}) },
      });
    } catch (error) {
      this.deps.logger.error({ err: error, cycleId: cycle.id, decisionId }, 'self-evolve decision could not be completed');
    }
  }
  /** Why a cycle was stopped, read once it stopped; null when the read fails (it is then not taken as a cancel). */
  private stopReasonOf(cycleId: string): ReturnType<SelfEvolveCycleRepo['stopReason']> {
    try {
      return this.deps.cycles.stopReason(cycleId);
    } catch (error) {
      this.deps.logger.error({ err: error, cycleId }, 'why a self-evolve cycle stopped could not be read');
      return null;
    }
  }

  /**
   * Records a cancelled cycle's spend as a decision. A cycle the platform
   * started closes its own decision with what it spent, without starting the
   * governor's backoff (a person stopped it; it did not fail). A cycle a
   * member started is recorded as the canceller's decision.
   */
  private recordCancel(cycle: SelfEvolveCycle, costUsd: number, cancelledBy: string, decisionId: string | undefined): void {
    const governor = this.deps.governor;
    if (!governor) return;
    const outcome = { status: 'cancelled', cycleId: cycle.id, cancelledBy, costUsd };
    try {
      if (decisionId !== undefined) {
        governor.settle(cycle.organizationId, decisionId, { succeeded: false, costUsd, outcome });
        return;
      }
      governor.recordPerson(cycle.organizationId, cancelledBy, {
        action: CYCLE_CANCELLED_ACTION, subjectKind: 'capability', subjectId: cycle.capabilityId,
        reason: `cancelled the cycle ${cycle.startedBy === cancelledBy ? 'they started' : `${cycle.startedBy ?? 'the platform'} started`}, after it spent $${costUsd.toFixed(4)}`,
        evidence: { ...outcome, trigger: cycle.trigger, releaseId: cycle.releaseId, startedBy: cycle.startedBy },
        costUsd,
      });
    } catch (error) {
      this.deps.logger.error({ err: error, cycleId: cycle.id, decisionId }, 'cancelled self-evolve cycle decision could not be recorded');
    }
  }
}

/** Why the platform started a cycle on its own, for its decision record. */
function startReason(trigger: SelfEvolveTrigger, minScore: number): string {
  switch (trigger) {
    case 'regression': return `the capability's judged score fell below ${minScore}`;
    case 'schedule': return 'its self-evolve schedule fired';
    case 'observer': return 'the observer mined failure modes from its recent failures';
    case 'manual': return 'a person started it';
  }
}

/** The capability's own evaluation datasets followed by a trigger's extra ones, each once. */
/**
 * The datasets a cycle evaluates on: its own, then each extra one while the
 * total stays within what one evolution reads, so cases mined later never
 * make the cycle fail. Extra datasets that did not fit are left out.
 */
function evaluationDatasets(own: readonly string[], extra: readonly string[], caseCount: (id: string) => number): { datasetIds: string[]; leftOut: string[] } {
  const datasetIds = [...new Set(own)];
  const leftOut: string[] = [];
  let total = datasetIds.reduce((sum, id) => sum + caseCount(id), 0);
  for (const id of new Set(extra)) {
    if (datasetIds.includes(id)) continue;
    const cases = caseCount(id);
    if (total + cases > MAX_DATASET_CASES) { leftOut.push(id); continue; }
    datasetIds.push(id);
    total += cases;
  }
  return { datasetIds, leftOut };
}

function refuse(refusal: SelfEvolveRefusal): SelfEvolveStartResult {
  return { ok: false, refusal };
}

function targetEnvironment(capability: Capability): string {
  return capability.selfEvolveTargetEnv.trim() || DEFAULT_TARGET_ENVIRONMENT;
}

/** The active release with the highest capability version, so a canary pair resolves to the newer one. */
function newestActive(releases: Release[]): Release | null {
  return releases.reduce<Release | null>((best, release) => (!best || release.capabilityVersion > best.capabilityVersion ? release : best), null);
}

/**
 * Parses the release manifest and stamps it with its capability, which
 * promotion needs to turn an approved candidate into a release.
 */
function prepareManifest(
  release: Release,
  capabilityId: string,
): { ok: true; manifest: Manifest; hash: string; sourceHash: string } | { ok: false; reason: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(release.manifest);
  } catch {
    return { ok: false, reason: `release ${release.id} has a manifest that is not valid JSON` };
  }
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: `release ${release.id} has an invalid manifest: ${parsed.error.issues.map((issue) => issue.message).join('; ')}` };
  }
  const manifest: Manifest = { ...parsed.data, metadata: { ...parsed.data.metadata, capabilityId } };
  return { ok: true, manifest, hash: computeManifestHash(manifest), sourceHash: computeManifestHashFromJson(release.manifest) };
}

/** Maps an evolution run onto the cycle's terminal state. */
function toOutcome(result: EvolutionResult): SelfEvolveCycleOutcome {
  const baselineScore = result.history[0]?.score ?? null;
  const candidateScores = result.history.filter((entry) => entry.revised).map((entry) => entry.score);
  const candidateScore = candidateScores.length > 0 ? Math.max(...candidateScores) : null;
  const common = { baselineScore, candidateScore, costUsd: result.totalCost };
  const proposal = result.proposals?.[0];
  if (proposal) {
    return { ...common, status: 'proposed', candidateHash: proposal.candidateHash ?? null, proposalId: proposal.id, error: result.error ?? null };
  }
  if (result.error) return { ...common, status: 'failed', error: result.error };
  if (result.passed) return { ...common, status: 'healthy' };
  return { ...common, status: 'no_improvement' };
}
