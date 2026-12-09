import type { AppConfig, CasStore } from '@promptsheon/shared';

/** Observable state of a capability's self-evolve loop. */
export interface SelfEvolveState {
  status: 'idle';
  cycleCount: number;
}

/**
 * Placeholder for the capability-level self-evolve loop, which is not
 * available.
 *
 * The earlier implementation revised a flat `{ systemPrompt, tools }` blob
 * that no stored manifest or release has (they are Manifest DAGs), was fed no
 * evaluation results and an environment name as its manifest hash, and
 * reported every revision as `promoted` without any promotion. It could not
 * produce a correct result, so it was removed rather than left pretending.
 * Governed prompt evolution lives in `GoalBasedEvolutionAgent`, which
 * validates candidates and files mutation proposals for approval.
 *
 * The constructor keeps its original signature so existing wiring compiles;
 * both arguments are intentionally unused.
 */
export class EvolutionAgent {
  constructor(_config: AppConfig, _deps: { cas: CasStore }) {}

  /** The loop never runs, so every capability is idle with no cycles. */
  getState(_capabilityId: string): SelfEvolveState {
    return { status: 'idle', cycleCount: 0 };
  }
}
