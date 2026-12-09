/**
 * Branch — a movable pointer (head commit oid) to a linear history
 * within a repository.
 */

export interface Branch {
  id: string;
  repositoryId: string;
  name: string;
  headCommitOid: string | null;
  isProtected: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Fields to create a branch, optionally from another branch. */
export interface BranchCreateInput {
  repositoryId: string;
  name: string;
  headCommitOid?: string | null;
  isProtected?: boolean;
  fromBranch?: string;
}

/** Fields of a branch that can change: its head commit and protection. */
export interface BranchUpdateInput {
  headCommitOid?: string;
  isProtected?: boolean;
}
