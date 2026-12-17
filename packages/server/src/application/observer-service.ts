import type { Capability, Dataset, DatasetCase } from '@promptsheon/shared';
import type { Augmentation, Augmenter } from '../agents/observer/augmenter.js';
import { miningCalls, type FailureExample, type FailureMiner, type FailureMode, type MinedFailures } from '../agents/observer/failure-miner.js';
import type { ObservedFailure } from '../repos/observed-failures.js';
import type { DecisionRecord } from '../repos/decisions.js';
import { describeRefusal, type AutonomyGovernor } from './autonomy-governor.js';
import type { SelfEvolveStartOptions, SelfEvolveStartResult } from './self-evolve-service.js';

/** Name of the dataset of a capability that the observer's mined cases go to. */
export const MINED_FAILURES_DATASET_NAME = 'Mined failures';
/** Decision recorded when the observer mines a capability's failures. */
export const OBSERVER_MINED_ACTION = 'observer.mined';
/** Decision recorded when the observer adds cases written from failure modes. */
export const OBSERVER_AUGMENTED_ACTION = 'observer.augmented';
/** Who the observer's decisions name as their actor. */
const OBSERVER_ACTOR = 'observer';

/** Fewest failures worth mining; fewer is noise, and observing them would spend for nothing. */
const MIN_FAILURES = 3;
/** Most failures one observation reads and mines. */
const MAX_FAILURES = 40;
/** Oldest failure an observation considers. */
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Least time between two observations of one capability. */
export const MIN_OBSERVE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Failure modes the augmenter writes cases for, the largest first. */
const MAX_MODES_AUGMENTED = 3;
/** Cases the augmenter writes per failure mode. */
const CASES_PER_MODE = 3;
/**
 * Most cases the mined-failures dataset holds. A self-evolve cycle scores
 * every case of its datasets, so an unbounded dataset would make each cycle
 * dearer and eventually exceed what the evolver accepts.
 */
export const MAX_MINED_CASES = 30;
/** Spend reserved per observer model call until its real cost is known: a generous bound for one call within its token limit. */
const ESTIMATED_CALL_USD = 0.05;
/** Decisions about a capability searched for its last observation. */
const DECISION_LOOKBACK = 100;

/** The observer agents for one organization, billed to it. */
export interface ObserverAgents {
  miner: Pick<FailureMiner, 'mine'>;
  augmenter: Pick<Augmenter, 'augment'>;
}

/** Collaborators of {@link ObserverService}, each narrowed to what it uses. */
export interface ObserverServiceDeps {
  capabilities: { findByIdInOrg(id: string, organizationId: string): Capability | null };
  failures: { recentForCapability(organizationId: string, capabilityId: string, options: { since: string; limit: number }): ObservedFailure[] };
  datasets: {
    findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Dataset[];
    findCasesInOrg(datasetId: string, organizationId: string): DatasetCase[] | null;
    createInOrg(data: { capabilityId: string; name: string; description?: string }, organizationId: string): Dataset | null;
    addCaseInOrg(datasetId: string, organizationId: string, data: { inputs: string; expected: string; description?: string }): DatasetCase | null;
  };
  decisions: { list(organizationId: string, options: { subjectKind?: string; subjectId?: string; limit: number }): DecisionRecord[] };
  governor: Pick<AutonomyGovernor, 'permit' | 'recordPlatform' | 'complete'>;
  /**
   * The observer agents billed to an organization, reporting each call's
   * spend to `onSpent`; undefined where Claude is not the provider.
   */
  agentsFor: (organizationId: string, onSpent: (costUsd: number) => void) => ObserverAgents | undefined;
  evolution: { start(capabilityId: string, organizationId: string, trigger: 'observer', options?: SelfEvolveStartOptions): Promise<SelfEvolveStartResult> };
  logger: { info(data: Record<string, unknown>, message: string): void; error(data: Record<string, unknown>, message: string): void };
  /** Clock in epoch milliseconds; injectable for deterministic tests. */
  now?: () => number;
}

/** What one observation of a capability did. */
export type ObservationReport =
  | { status: 'not_found' }
  /** Claude, which the observer agents run on, is not this deployment's provider. */
  | { status: 'unavailable' }
  /** The capability was observed less than {@link MIN_OBSERVE_INTERVAL_MS} ago. */
  | { status: 'too_soon'; nextAt: string }
  /** Too few new failures to be worth mining. */
  | { status: 'quiet'; failures: number }
  /** The organization's autonomy does not allow observing now. */
  | { status: 'refused'; reason: string }
  | { status: 'failed'; stage: 'mine' | 'augment'; error: string; modes: FailureMode[]; costUsd: number }
  | {
    status: 'observed';
    failures: number;
    modes: FailureMode[];
    /** Ids of the cases added to the mined-failures dataset. */
    caseIds: string[];
    /** Why nothing past mining was done, when the organization's autonomy stopped it. */
    evolveRefusal: string | null;
    /** The self-evolve cycle asked for, when one was. */
    cycle: SelfEvolveStartResult | null;
    costUsd: number;
  };

/** Adds up what one observation's model calls spent. */
class SpendTally {
  total = 0;
  readonly add = (costUsd: number): void => { this.total += costUsd; };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The observer: reads a capability's recent failures, has the failure miner
 * group them into named failure modes, has the augmenter turn the largest
 * modes into new evaluation cases, and starts a self-evolve cycle that
 * scores against them.
 *
 * Every step is the platform acting on its own, so each asks the
 * organization's autonomy first: mining needs `observe`; writing cases and
 * evolving need `evolve`. Each is recorded as a decision with its estimated
 * cost reserved, and completed with what it spent and how it ended, so a
 * failure starts the governor's backoff. Nothing is spent or written when
 * the governor refuses. Cases go only to the capability's own
 * mined-failures dataset, never to a sealed one, and never copy an
 * existing case.
 */
export class ObserverService {
  private readonly now: () => number;

  constructor(private readonly deps: ObserverServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  async observe(organizationId: string, capabilityId: string): Promise<ObservationReport> {
    const capability = this.deps.capabilities.findByIdInOrg(capabilityId, organizationId);
    if (!capability) return { status: 'not_found' };

    const lastObservedAt = this.lastObservedAt(organizationId, capabilityId);
    if (lastObservedAt !== null && lastObservedAt + MIN_OBSERVE_INTERVAL_MS > this.now()) {
      return { status: 'too_soon', nextAt: new Date(lastObservedAt + MIN_OBSERVE_INTERVAL_MS).toISOString() };
    }
    const since = new Date(Math.max(this.now() - WINDOW_MS, lastObservedAt ?? 0)).toISOString();
    const failures = this.deps.failures.recentForCapability(organizationId, capabilityId, { since, limit: MAX_FAILURES });
    if (failures.length < MIN_FAILURES) return { status: 'quiet', failures: failures.length };

    const tally = new SpendTally();
    const agents = this.deps.agentsFor(organizationId, tally.add);
    if (!agents) return { status: 'unavailable' };

    const miningEstimate = miningCalls(failures.length) * ESTIMATED_CALL_USD;
    const observe = this.deps.governor.permit(organizationId, 'observe', miningEstimate);
    if (!observe.ok) return { status: 'refused', reason: describeRefusal(observe.refusal) };

    const examples: FailureExample[] = failures.map(({ id, input, output, expected, reason }) => ({ id, input, output, expected, reason }));
    const mined = await this.step(organizationId, {
      action: OBSERVER_MINED_ACTION,
      capabilityId,
      reason: `${failures.length} failures since ${since}`,
      evidence: { failureIds: failures.map((failure) => failure.id), since },
      estimateUsd: miningEstimate,
      tally,
      run: () => agents.miner.mine(examples),
      outcome: (result: MinedFailures) => ({ modes: result.modes, rejectedModes: result.rejected }),
    });
    if (!mined.ok) return { status: 'failed', stage: 'mine', error: mined.error, modes: [], costUsd: tally.total };
    const { modes } = mined.value;
    const observed = { status: 'observed' as const, failures: failures.length, modes };
    if (modes.length === 0) return { ...observed, caseIds: [], evolveRefusal: null, cycle: null, costUsd: tally.total };

    const targets = modes.slice(0, MAX_MODES_AUGMENTED);
    const augmentEstimate = targets.length * ESTIMATED_CALL_USD;
    const evolve = this.deps.governor.permit(organizationId, 'evolve', augmentEstimate);
    if (!evolve.ok) return { ...observed, caseIds: [], evolveRefusal: describeRefusal(evolve.refusal), cycle: null, costUsd: tally.total };

    const augmented = await this.step(organizationId, {
      action: OBSERVER_AUGMENTED_ACTION,
      capabilityId,
      reason: `${targets.length} failure modes turned into evaluation cases`,
      evidence: { modes: targets.map((mode) => mode.name) },
      estimateUsd: augmentEstimate,
      tally,
      run: () => this.augment(organizationId, capabilityId, agents.augmenter, targets, examples),
      outcome: (result: { datasetId: string | null; caseIds: string[]; dropped: number }) => ({ ...result }),
    });
    if (!augmented.ok) return { status: 'failed', stage: 'augment', error: augmented.error, modes, costUsd: tally.total };

    const { datasetId } = augmented.value;
    const cycle = await this.deps.evolution.start(capabilityId, organizationId, 'observer', datasetId ? { extraDatasetIds: [datasetId] } : {});
    this.deps.logger.info({ organizationId, capabilityId, modes: modes.length, cases: augmented.value.caseIds.length, cycle: cycle.ok ? cycle.cycle.id : cycle.refusal }, 'observer mined failures');
    return { ...observed, caseIds: augmented.value.caseIds, evolveRefusal: null, cycle, costUsd: tally.total };
  }

  /**
   * Runs one autonomous step as a recorded decision: its estimate is
   * reserved against the daily cap until it ends, then the decision is
   * completed with what the step spent and its outcome, or its error.
   */
  private async step<T>(organizationId: string, step: {
    action: string;
    capabilityId: string;
    reason: string;
    evidence: Record<string, unknown>;
    estimateUsd: number;
    tally: SpendTally;
    run: () => Promise<T>;
    outcome: (value: T) => Record<string, unknown>;
  }): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    const spentBefore = step.tally.total;
    const decision = this.deps.governor.recordPlatform(organizationId, {
      actorId: OBSERVER_ACTOR, action: step.action, subjectKind: 'capability', subjectId: step.capabilityId,
      reason: step.reason, evidence: step.evidence, costUsd: step.estimateUsd,
    });
    let result: { ok: true; value: T } | { ok: false; error: string };
    try {
      result = { ok: true, value: await step.run() };
    } catch (error) {
      result = { ok: false, error: errorMessage(error) };
      this.deps.logger.error({ err: error, organizationId, capabilityId: step.capabilityId, action: step.action }, 'observer step failed');
    }
    this.deps.governor.complete(organizationId, decision.id, {
      succeeded: result.ok,
      costUsd: step.tally.total - spentBefore,
      outcome: result.ok ? step.outcome(result.value) : { error: result.error },
    });
    return result;
  }

  /**
   * Writes cases for each failure mode into the capability's mined-failures
   * dataset, creating it on first use, until the dataset is full. Every
   * case of every dataset of the capability, sealed ones included, is
   * forbidden to the augmenter, so it can neither copy a held-out test nor
   * repeat a case already there.
   */
  private async augment(
    organizationId: string,
    capabilityId: string,
    augmenter: Pick<Augmenter, 'augment'>,
    modes: readonly FailureMode[],
    examples: readonly FailureExample[],
  ): Promise<{ datasetId: string | null; caseIds: string[]; dropped: number }> {
    const datasets = this.deps.datasets.findByCapabilityIdInOrg(capabilityId, organizationId);
    const existing = datasets.flatMap((dataset) => this.deps.datasets.findCasesInOrg(dataset.id, organizationId) ?? []);
    const forbidden = existing.map((testCase) => testCase.inputs);
    let dataset = datasets.find((candidate) => candidate.name === MINED_FAILURES_DATASET_NAME && !candidate.sealed) ?? null;
    let room = MAX_MINED_CASES - (dataset ? (this.deps.datasets.findCasesInOrg(dataset.id, organizationId) ?? []).length : 0);
    const caseIds: string[] = [];
    let dropped = 0;
    for (const mode of modes) {
      if (room <= 0) break;
      const written: Augmentation = await augmenter.augment(mode, examples, Math.min(CASES_PER_MODE, room), forbidden);
      dropped += written.dropped;
      for (const testCase of written.cases) {
        if (room <= 0) break;
        dataset ??= this.deps.datasets.createInOrg({
          capabilityId,
          name: MINED_FAILURES_DATASET_NAME,
          description: 'Cases the observer wrote from failure modes it mined from this agent\'s recent failures.',
        }, organizationId);
        if (!dataset) throw new Error(`capability ${capabilityId} has no dataset the observer may write to`);
        const inputs = JSON.stringify(testCase.inputs);
        const added = this.deps.datasets.addCaseInOrg(dataset.id, organizationId, {
          inputs,
          expected: JSON.stringify(testCase.expected),
          description: `Mined failure mode: ${mode.name}. ${mode.hypothesis}`,
        });
        if (!added) throw new Error(`the mined-failures dataset ${dataset.id} could not take a case`);
        caseIds.push(added.id);
        forbidden.push(inputs);
        room -= 1;
      }
    }
    return { datasetId: dataset?.id ?? null, caseIds, dropped };
  }

  /** When the observer last mined this capability, in epoch milliseconds, or null. */
  private lastObservedAt(organizationId: string, capabilityId: string): number | null {
    const last = this.deps.decisions.list(organizationId, { subjectKind: 'capability', subjectId: capabilityId, limit: DECISION_LOOKBACK })
      .find((decision) => decision.action === OBSERVER_MINED_ACTION && decision.actorKind === 'platform');
    return last ? Date.parse(last.createdAt) : null;
  }
}
