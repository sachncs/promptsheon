/** A suggested change for a capability version. */
export interface Recommendation {
  id: string;
  capabilityVersionId: string;
  type: string;
  payload: string;
  createdAt: string;
}

/** The decision recorded for a recommendation. */
export interface Decision {
  id: string;
  recommendationId: string;
  payload: string;
  createdAt: string;
}
