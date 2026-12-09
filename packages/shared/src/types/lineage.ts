/** What created a lineage edge: a `recommendation`, a `manual` edit or a `migration`. */
export type LineageSource = 'recommendation' | 'manual' | 'migration';

/** A parent-to-child relation between capability versions. */
export interface LineageEdge {
  id: number;
  capabilityId: string;
  parentCapabilityId: string;
  parentVersion: number;
  childCapabilityId: string;
  childVersion: number;
  source: LineageSource;
  recommendationId: string | null;
  createdAt: string;
  createdBy: string;
  notes: string;
}
