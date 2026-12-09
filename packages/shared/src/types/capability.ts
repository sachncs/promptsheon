/**
 * A deployable unit of work in a project. The `selfEvolve*` fields configure governed
 * self-evolution: whether it is on, the minimum score, the proposal limit per release, the
 * cooldown, the target environment and the dataset.
 */
export interface Capability {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  selfEvolveEnabled: boolean;
  selfEvolveMinScore: number;
  selfEvolveMaxRevisions: number;
  selfEvolveCooldownSec: number;
  selfEvolveTargetEnv: string;
  selfEvolveDatasetId: string;
}
