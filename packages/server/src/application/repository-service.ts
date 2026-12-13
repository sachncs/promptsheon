import type {
  Branch,
  Repository,
  RepositoryCreateInput,
  RepositoryUpdateInput,
} from '@promptsheon/shared';

/**
 * True when `branch` of `repository` may move only by merging a reviewed merge request.
 *
 * A branch is protected when it is flagged so or is the repository's default branch (which can
 * be repointed after creation, so the flag alone would miss it). Protection binds only while the
 * repository asks for review (`minApprovers > 0`) or for signed releases: a direct commit is new
 * and therefore both unreviewed and unsigned, so letting one land would make either setting
 * advisory. Every route that moves or removes a branch head consults this one rule.
 */
export function branchMovesOnlyByMerge(
  repository: Pick<Repository, 'defaultBranch' | 'minApprovers' | 'requireSignedReleases'>,
  branch: Pick<Branch, 'name' | 'isProtected'>,
): boolean {
  const protectedBranch = branch.isProtected || branch.name === repository.defaultBranch;
  return protectedBranch && (repository.minApprovers > 0 || repository.requireSignedReleases);
}

/**
 * The 409 body refusing a change to a branch {@link branchMovesOnlyByMerge} protects: a direct
 * commit, or staging a file there. Such a branch's files are always its head commit's files.
 */
export function protectedBranchRefusal(branch: string) {
  return {
    error: {
      code: 'PROTECTED_BRANCH',
      message: `branch '${branch}' is protected: change files on another branch and merge it through an approved merge request`,
    },
  } as const;
}

/** Persistence boundary required by repository use cases. */
export interface RepositoryStore {
  listByWorkspace(workspaceId: string): Repository[];
  findByIdInOrg(id: string, organizationId: string): Repository | null;
  workspaceBelongsToOrg(workspaceId: string, organizationId: string): boolean;
  create(input: RepositoryCreateInput): Repository;
  update(id: string, input: RepositoryUpdateInput): Repository | null;
}

/**
 * Application boundary for repository lifecycle and tenant access.
 *
 * Every operation is scoped to the caller's organization. A caller without
 * one (`null`) is refused, never served unscoped: an absent organization must
 * not widen access to every tenant's repositories.
 */
export class RepositoryService {
  constructor(private readonly store: RepositoryStore) {}

  listByWorkspace(workspaceId: string, organizationId: string | null): Repository[] | null {
    if (!organizationId || !this.store.workspaceBelongsToOrg(workspaceId, organizationId)) return null;
    return this.store.listByWorkspace(workspaceId);
  }

  get(id: string, organizationId: string | null): Repository | null {
    return organizationId ? this.store.findByIdInOrg(id, organizationId) : null;
  }

  create(input: RepositoryCreateInput, organizationId: string | null): Repository | null {
    if (!organizationId || !this.store.workspaceBelongsToOrg(input.workspaceId, organizationId)) return null;
    return this.store.create(input);
  }

  update(id: string, input: RepositoryUpdateInput, organizationId: string | null): Repository | null {
    if (!this.get(id, organizationId)) return null;
    return this.store.update(id, input);
  }
}
