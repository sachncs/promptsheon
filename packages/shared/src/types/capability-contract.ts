/**
 * A capability's promises: blast radius, success rubric, input and output schemas and service-level
 * targets.
 */
export interface CapabilityContract {
  capabilityId: string;
  blastRadius: string;
  successRubric: string;
  autoPromotable: boolean;
  inputSchema: string;
  outputSchema: string;
  sloMaxP95Ms: number;
  sloMinSuccess: number;
  sloMaxHallu: number;
  updatedAt: string;
}
