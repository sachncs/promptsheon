/** An immutable version of a capability: its manifest and the content hash of it. */
export interface CapabilityVersion {
  id: string;
  capabilityId: string;
  version: number;
  manifest: string;
  manifestHash: string;
  createdAt: string;
  createdBy: string;
  /** The repository whose commit this version was made from; null for a version made any other way. */
  sourceRepositoryId?: string | null;
  /** The commit whose bound file this version was made from. */
  sourceCommitOid?: string | null;
  /** The repository path of that bound file. */
  sourcePath?: string | null;
}
