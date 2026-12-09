/** An immutable version of a capability: its manifest and the content hash of it. */
export interface CapabilityVersion {
  id: string;
  capabilityId: string;
  version: number;
  manifest: string;
  manifestHash: string;
  createdAt: string;
  createdBy: string;
}
