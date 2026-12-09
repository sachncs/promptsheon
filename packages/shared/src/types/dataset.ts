/** A named collection of evaluation cases for a capability. */
export interface Dataset {
  id: string;
  capabilityId: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

/** One evaluation case: inputs and the expected output. */
export interface DatasetCase {
  id: string;
  datasetId: string;
  seq: number;
  inputs: string;
  expected: string;
  description: string;
}
