/**
 * A capability bound to one file of a repository branch. Merging a change to
 * that file into the branch makes the capability's next version from the
 * merged content; a change that does not validate or fails the security scan
 * is refused before the branch moves.
 */
export interface CapabilityRepoBinding {
  capabilityId: string;
  repositoryId: string;
  /** The repository's display name, so the console need not look it up. */
  repositoryName: string;
  branch: string;
  path: string;
  createdBy: string;
  createdAt: string;
  /** The newest commit whose bound file the capability took; null until the first sync. */
  lastSyncedCommitOid: string | null;
  /** The version that commit made; null when its content matched the newest version, or once that version is deleted. */
  lastSyncedVersionId: string | null;
  /** That version's number, when it still exists. */
  lastSyncedVersion: number | null;
  lastSyncedAt: string | null;
}

/** A repository path that drives a capability, as the repository's file view shows it. */
export interface RepositoryPathBinding {
  path: string;
  branch: string;
  capabilityId: string;
  capabilityName: string;
}
