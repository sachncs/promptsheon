/**
 * Earlier self-evolve status vocabulary. The API reports `idle`, `running`, `healthy`, `proposed`,
 * `no_improvement` or `failed`; see `docs/operations/self-evolve.md`.
 */
export type SelfEvolveStatus = 'idle' | 'detected' | 'revising' | 'validating' | 'promoted' | 'rejected';

/**
 * Earlier self-evolve state shape, superseded by the state the server returns from `GET
 * /api/capabilities/:id/self-evolve`.
 */
export interface SelfEvolveState {
  capabilityId: string;
  targetEnv: string;
  lastAttemptAt: string | null;
  lastPromoteAt: string | null;
  lastScore: number | null;
  lastRevisionIndex: number;
  cycleStartedAt: string | null;
  lastStatus: SelfEvolveStatus;
  lastError: string;
}
