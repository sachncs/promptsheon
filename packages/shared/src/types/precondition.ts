/** A named command that must succeed before a capability runs. */
export interface Precondition {
  id: string;
  capabilityId: string;
  name: string;
  command: string;
  timeoutSec: number;
  enabled: boolean;
  createdAt: string;
  updatedAt?: string;
}
