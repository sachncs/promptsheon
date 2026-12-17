import { z } from 'zod';
import type { OrgRole } from '@promptsheon/shared';
import { BRANCH_NAME_MAX_LENGTH, BranchNameSchema } from '@promptsheon/shared/validation';
import type { BranchItem, CommitItem, MergeRequest, MergeRequestApproval, RepositorySummary } from './api';

/**
 * The repository page's view of the server's branch and merge-request rules:
 * which branches only a merged merge request may move, which branch names the
 * server accepts, whether a merge request's reviews let it merge, and the
 * multi-step "save my change through a merge request" flow a protected branch
 * requires. Everything here is pure or takes its API calls as arguments, so it
 * runs under `node --test` without a browser.
 */

/** Why a branch moves only through a merged merge request. */
export type ProtectionReason = 'approvals-required' | 'signed-releases-required';

/** Whether a branch accepts direct commits, and when it does not, why. */
export interface BranchProtection {
  /** True when a direct commit is refused with `PROTECTED_BRANCH`. */
  readonly movesOnlyByMerge: boolean;
  /** Why it is protected; empty when it is not. */
  readonly reasons: readonly ProtectionReason[];
}

/**
 * The server's commit rule for `branchName` (`branchMovesOnlyByMerge`): a
 * branch is protected when it is the default branch or flagged protected, and
 * a protected branch moves only by merge while the repository requires
 * approvals or signed releases. A branch missing from `branches` is judged by
 * the default-branch rule alone.
 */
export function branchProtection(
  repository: Pick<RepositorySummary, 'defaultBranch' | 'minApprovers' | 'requireSignedReleases'>,
  branchName: string,
  branches: ReadonlyArray<Pick<BranchItem, 'name' | 'isProtected'>>,
): BranchProtection {
  const flagged = branches.some((branch) => branch.name === branchName && branch.isProtected);
  if (!flagged && branchName !== repository.defaultBranch) return { movesOnlyByMerge: false, reasons: [] };
  const reasons: ProtectionReason[] = [];
  if (repository.minApprovers > 0) reasons.push('approvals-required');
  if (repository.requireSignedReleases) reasons.push('signed-releases-required');
  return { movesOnlyByMerge: reasons.length > 0, reasons };
}

/** One sentence saying why `protection` refuses direct commits, for the branch banner. */
export function protectionExplanation(
  protection: BranchProtection,
  repository: Pick<RepositorySummary, 'minApprovers'>,
): string {
  const parts = protection.reasons.map((reason) =>
    reason === 'approvals-required'
      ? `${repository.minApprovers} approval${repository.minApprovers === 1 ? '' : 's'} required`
      : 'signed releases required',
  );
  return `Changes reach this branch only through an approved merge request (${parts.join(', ')}).`;
}

/**
 * A branch name for a change to `path` that no branch in `existingNames` has:
 * `change/<path as a slug>`, with `-2`, `-3`… appended on a collision.
 */
export function suggestBranchName(path: string, existingNames: Iterable<string>): string {
  const taken = new Set(existingNames);
  const slug = path
    .trim()
    .replace(/\.[^./]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .toLowerCase();
  const base = `change/${slug || 'update'}`.slice(0, BRANCH_NAME_MAX_LENGTH);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, BRANCH_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const stagedFileFields = {
  path: z.string().trim().min(1, 'Enter a file path.').max(500, 'Use at most 500 characters.'),
  content: z.string(),
  message: z.string().trim().max(500, 'Use at most 500 characters.'),
};

/** The commit form when the selected branch takes direct commits; the branch field is unused. */
export const DirectCommitFormSchema = z.object({ ...stagedFileFields, newBranch: z.string() });

/** The values of the commit form, whichever schema validates them. */
export type CommitFormValues = z.infer<typeof DirectCommitFormSchema>;

/**
 * The commit form when the selected branch is protected: the change goes to a
 * new branch, which must be a valid name no branch in `existingNames` has.
 */
export function proposeChangeFormSchema(existingNames: ReadonlySet<string>) {
  return z.object({
    ...stagedFileFields,
    newBranch: BranchNameSchema.refine((name) => !existingNames.has(name), 'A branch with this name already exists.'),
  });
}

/** The "New branch" form; the name must be new. */
export function newBranchFormSchema(existingNames: ReadonlySet<string>) {
  return z.object({
    name: BranchNameSchema.refine((name) => !existingNames.has(name), 'A branch with this name already exists.'),
    fromBranch: z.string().min(1, 'Pick the branch to start from.'),
  });
}

/** The commit message the form sends: the one typed, else `Update <path>`. */
export function commitMessageFor(values: Pick<CommitFormValues, 'path' | 'message'>): string {
  return values.message.trim() || `Update ${values.path.trim()}`;
}

/** The API calls {@link proposeChange} makes, in the order it makes them. */
export interface ProposeChangeApi {
  createBranch(input: { name: string; fromBranch: string }): Promise<Pick<BranchItem, 'name'>>;
  putFile(path: string, content: string, ref: string): Promise<unknown>;
  commit(ref: string, message: string): Promise<Pick<CommitItem, 'oid'>>;
  openMergeRequest(input: {
    title: string;
    description: string;
    sourceBranch: string;
    targetBranch: string;
    sourceCommitOid: string;
  }): Promise<Pick<MergeRequest, 'id' | 'number'>>;
}

/** A change to save through a merge request into the protected `targetBranch`. */
export interface ProposedChange {
  readonly targetBranch: string;
  readonly newBranch: string;
  readonly path: string;
  readonly content: string;
  readonly message: string;
}

/** The step of {@link proposeChange} that failed. */
export type ProposeChangeStep = 'create-branch' | 'stage-file' | 'commit' | 'open-merge-request';

/** What {@link proposeChange} did: everything, or every step up to the one that failed. */
export type ProposeChangeOutcome =
  | {
      readonly kind: 'opened';
      readonly branch: string;
      readonly commitOid: string;
      readonly mergeRequest: Pick<MergeRequest, 'id' | 'number'>;
    }
  | {
      readonly kind: 'failed';
      readonly step: ProposeChangeStep;
      /** The branch, when it was created before the failure; the page selects it. */
      readonly branch: string | null;
      /** The commit, when it was made before the failure. */
      readonly commitOid: string | null;
      readonly error: unknown;
    };

/**
 * Save a change to a protected branch the only way the server allows: create
 * `newBranch` from `targetBranch`, stage the file on it, commit there, then
 * open a merge request from it into `targetBranch`. The steps run in order and
 * stop at the first failure; the outcome names that step and what was already
 * created, so the page can say exactly where the change is. It never rejects.
 */
export async function proposeChange(api: ProposeChangeApi, change: ProposedChange): Promise<ProposeChangeOutcome> {
  let branch: string | null = null;
  let commitOid: string | null = null;
  let step: ProposeChangeStep = 'create-branch';
  try {
    branch = (await api.createBranch({ name: change.newBranch, fromBranch: change.targetBranch })).name;
    step = 'stage-file';
    await api.putFile(change.path, change.content, branch);
    step = 'commit';
    commitOid = (await api.commit(branch, change.message)).oid;
    step = 'open-merge-request';
    const mergeRequest = await api.openMergeRequest({
      title: change.message,
      description: `Changes ${change.path} on ${branch}.`,
      sourceBranch: branch,
      targetBranch: change.targetBranch,
      sourceCommitOid: commitOid,
    });
    return { kind: 'opened', branch, commitOid, mergeRequest };
  } catch (error: unknown) {
    return { kind: 'failed', step, branch, commitOid, error };
  }
}

/**
 * What happened, for a failed {@link proposeChange}: which step failed, why
 * (`reason`, the server's message), what was already created and what to do next.
 */
export function proposeFailureMessage(
  outcome: Extract<ProposeChangeOutcome, { kind: 'failed' }>,
  targetBranch: string,
  reason: string,
): string {
  switch (outcome.step) {
    case 'create-branch':
      return `The branch could not be created, so nothing was saved: ${reason}`;
    case 'stage-file':
      return `Branch ${outcome.branch ?? ''} was created and is now selected, but the file could not be staged on it: ${reason}. Stage and commit it again on that branch.`;
    case 'commit':
      return `Branch ${outcome.branch ?? ''} was created and the file is staged on it (now selected), but the commit failed: ${reason}. Commit again on that branch.`;
    case 'open-merge-request':
      return `Your change is committed on branch ${outcome.branch ?? ''} (now selected), but the merge request into ${targetBranch} could not be opened: ${reason}. Open it from the Merge requests tab.`;
  }
}

/** Why a merge request cannot merge yet, as far as its reviews show. */
export type MergeBlocker = 'not-open' | 'changes-requested' | 'insufficient-approvals';

/** A merge request's review progress, counted with the server's merge-gate rule. */
export interface MergeReadiness {
  /** Approvals that count: from current approvers or admins other than the author. */
  readonly approvals: number;
  readonly required: number;
  /** Counting voters who requested changes; any one blocks the merge. */
  readonly objections: number;
  /** Null when the reviews allow the merge; the server still checks history and signatures. */
  readonly blocker: MergeBlocker | null;
}

/** The organization roles whose votes count toward, or block, a merge (the server's `APPROVING_ROLES`). */
const APPROVING_ROLES: ReadonlySet<OrgRole> = new Set<OrgRole>(['approver', 'admin']);

/**
 * The review gate of the merge route (`reviewGate`), evaluated on what the
 * page has read: a vote counts only from someone other than the author who
 * holds the approver or admin role now (`roleOf`, null for a non-member);
 * any counting `request_changes` blocks; otherwise at least `minApprovers`
 * counting approvals are needed.
 */
export function mergeReadiness(
  mergeRequest: Pick<MergeRequest, 'authorId' | 'status'>,
  votes: ReadonlyArray<Pick<MergeRequestApproval, 'userId' | 'decision'>>,
  minApprovers: number,
  roleOf: (userId: string) => OrgRole | null,
): MergeReadiness {
  const counting = votes.filter((vote) => {
    if (vote.userId === mergeRequest.authorId) return false;
    const role = roleOf(vote.userId);
    return role !== null && APPROVING_ROLES.has(role);
  });
  const approvals = new Set(counting.filter((vote) => vote.decision === 'approve').map((vote) => vote.userId)).size;
  const objections = new Set(counting.filter((vote) => vote.decision === 'request_changes').map((vote) => vote.userId)).size;
  const blocker: MergeBlocker | null =
    mergeRequest.status !== 'open'
      ? 'not-open'
      : objections > 0
        ? 'changes-requested'
        : approvals < minApprovers
          ? 'insufficient-approvals'
          : null;
  return { approvals, required: minApprovers, objections, blocker };
}

/** What each refusal of the merge and decision routes means for the person on the page. */
const MERGE_REQUEST_ERRORS: Readonly<Record<string, string>> = {
  CHANGES_REQUESTED: 'An approver requested changes. This merges only after every approver who objected approves.',
  INSUFFICIENT_APPROVALS: 'This merge request does not have enough approvals from current approvers or admins yet.',
  NOT_FAST_FORWARD:
    'The target branch has moved past this merge request’s commit. Commit your change on top of the latest target branch and open a new merge request.',
  COMMIT_NOT_REVIEWED: 'Only the reviewed source commit can be merged. Open a new merge request to merge a different commit.',
  UNSIGNED_COMMIT:
    'This repository requires signed releases, and the source commit has no valid signature. Sign it with an active organization key, then merge.',
  TARGET_BRANCH_MISSING: 'The target branch no longer exists, so there is nothing to merge into.',
  MERGE_CONFLICT: 'The merge request or its target branch changed while merging. Reload the page and try again.',
  INVALID_STATUS: 'This merge request is no longer open.',
  SELF_DECISION: 'You opened this merge request, so you cannot review it. Ask an approver to review it.',
  CAPABILITY_SYNC_FAILED: 'This merge changes a file that drives a capability, and the capability cannot take it, so nothing was merged.',
};

/**
 * A readable message for a failed merge-request action. `error` is the
 * client's `ApiError` (read structurally, so this stays free of the HTTP
 * client): a known code gets its explanation followed by the server's detail;
 * anything else gets the server's message, or `fallback`.
 */
export function mergeRequestErrorMessage(error: unknown, fallback: string): string {
  const code = readString(error, 'code');
  const detail = readString(error, 'message');
  const known = code ? MERGE_REQUEST_ERRORS[code] : undefined;
  if (known) return detail ? `${known} (${detail})` : known;
  return detail ?? fallback;
}

function readString(value: unknown, key: 'code' | 'message'): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  const field: unknown = (value as Record<typeof key, unknown>)[key];
  return typeof field === 'string' && field.trim() !== '' ? field : undefined;
}
