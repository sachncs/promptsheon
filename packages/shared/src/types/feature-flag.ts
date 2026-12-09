/** A named runtime switch with an optional value. */
export interface FeatureFlag {
  name: string;
  enabled: boolean;
  description: string;
  value: unknown;
  updatedAt: string;
}
