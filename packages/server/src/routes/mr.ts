import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MergeRequest, MergeRequestApproval, MergeRequestDiff } from '@promptsheon/shared';
import type { BranchRepo } from '../repos/branch.js';
import type { CommitRepo } from '../repos/commit.js';
import type { MergeRequestRepo } from '../repos/mr.js';
import { branchMovesOnlyByMerge, type RepositoryService } from '../application/repository-service.js';
import { EMPTY_TREE_OID, type RepoStore } from '../repos/repo-store.js';
import { countingApprovers } from '../application/release-service.js';
import { diffTrees } from '../application/merge-request-diff.js';
import type { CapabilityBindingService, CapabilitySyncPlan } from '../application/capability-binding-service.js';
import { capabilitySyncRefusal } from './capability-binding.js';
import type { MemberRoleLookup } from '../middleware/effective-role.js';
import type { SigningKeyRepo } from '../repos/signing-key.js';
import { unsignedCommitError, verifyCommitSignature } from './signing.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import { actingMemberId, organizationIdOf } from '../middleware/org-context.js';

const OpenMRSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  sourceBranch: z.string().min(1).max(120),
  targetBranch: z.string().min(1).max(120),
  sourceCommitOid: z.string().regex(/^[a-f0-9]{64}$/),
  requestedReviewers: z.array(z.string()).optional(),
});

/** The longest repository file path a review vote or comment may name. */
const MAX_REVIEW_PATH_LENGTH = 1024;

const ReviewPathSchema = z.string().max(MAX_REVIEW_PATH_LENGTH);

const DecisionSchema = z.object({
  decision: z.enum(['approve', 'request_changes']),
  comment: z.string().max(2000).optional(),
  path: ReviewPathSchema.optional(),
});

/** A comment's body is stored trimmed, so one of only whitespace is refused as empty. */
const CommentSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  path: ReviewPathSchema.optional(),
});

/**
 * A merge lands the reviewed source commit. `mergeCommitOid` is optional and, when sent, must name
 * that commit: it lets a caller assert what it believes it is merging.
 */
const MergeSchema = z.object({
  mergeCommitOid: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

const MergeRequestListQuerySchema = z.object({
  status: z.enum(['open', 'closed', 'all']).default('open'),
});
const RepositoryParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const MergeRequestParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

/** Collaborators injected into the mr route registration. */
export interface MRDeps {
  repositoryService: RepositoryService;
  branchRepo: BranchRepo;
  mrRepo: MergeRequestRepo;
  /** Resolves caller-supplied commit oids within the merge request's repository. */
  commitRepo: CommitRepo;
  /** Each voter's current organization role; only approvers and admins count or block. */
  voterRole: MemberRoleLookup;
  /** Verifies the merged commit's signature when the repository requires signed releases. */
  signingKeyRepo: Pick<SigningKeyRepo, 'findByIdInOrg'>;
  /** Reads the merged commit's files and lands them on the target branch; reads blobs for diffs. */
  repoStore: Pick<RepoStore, 'committedTree' | 'workingTreeOid' | 'checkoutTree' | 'readBlob'>;
  /** Checks a merge against the capabilities bound to the target's files, and makes their versions as it lands. */
  capabilitySync: Pick<CapabilityBindingService, 'planSync' | 'applySync'>;
}

/** What a capability sync plan tells a reader: per changed bound file, the capability and outcome. */
function syncPreview(plan: CapabilitySyncPlan) {
  return {
    changes: plan.changes.map(({ capabilityId, capabilityName, path, unchanged }) => ({ capabilityId, capabilityName, path, outcome: unchanged ? 'unchanged' : 'new-version' })),
    refusals: plan.refusals,
  };
}

/** Thrown inside a merge transaction when an unprotected target has uncommitted files a merge would drop. */
class TargetHasUncommittedChangesError extends Error {}

/** Why a merge request's reviews do not allow it to merge, or null when they do. */
interface ReviewRefusal {
  code: 'CHANGES_REQUESTED' | 'INSUFFICIENT_APPROVALS';
  message: string;
}

/**
 * The review gate of a merge: whether `mr`'s votes let it merge under `minApprovers`.
 *
 * Votes are weighed with the release gate's rule ({@link countingApprovers}): a vote counts only
 * while its voter holds the approver or admin role in `organizationId` now, so an editor's, a
 * demoted member's or a removed member's vote neither approves nor blocks. The author's own vote
 * never counts (the decision route refuses it; this keeps a vote seeded any other way out too).
 * A `request_changes` from any counting voter blocks the merge until they change their vote,
 * whatever the approval count. Votes bind to the request's `sourceCommitOid`, which never changes,
 * and the merge lands exactly that commit, so an approval always covers what is merged.
 */
function reviewGate(
  mr: Pick<MergeRequest, 'authorId'>,
  votes: ReadonlyArray<Pick<MergeRequestApproval, 'userId' | 'decision'>>,
  minApprovers: number,
  organizationId: string,
  voterRole: MemberRoleLookup,
): ReviewRefusal | null {
  const reviewers = votes.filter((vote) => vote.userId !== mr.authorId);
  // countingApprovers keeps the voters whose vote carries weight; asking it about the
  // request_changes voters as if they approved finds the objections that carry weight.
  const objectors = countingApprovers(
    reviewers.filter((vote) => vote.decision === 'request_changes').map((vote) => ({ userId: vote.userId, vote: 'approve' })),
    organizationId,
    voterRole,
  );
  if (objectors.length > 0) {
    return { code: 'CHANGES_REQUESTED', message: `changes requested by ${objectors.length} approver(s); they must approve before this merges` };
  }
  const approvers = countingApprovers(
    reviewers.map((vote) => ({ userId: vote.userId, vote: vote.decision })),
    organizationId,
    voterRole,
  );
  if (approvers.length < minApprovers) {
    return {
      code: 'INSUFFICIENT_APPROVALS',
      message: `at least ${minApprovers} approvals from current approvers or admins required (${approvers.length} so far)`,
    };
  }
  return null;
}

const COMMIT_NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'commit not found' } } as const;

/** The files of `branch` at its head commit `headOid` ({} with no head), or null when they cannot be read. */
function committedFilesOf(deps: Pick<MRDeps, 'commitRepo' | 'repoStore'>, repositoryId: string, branch: string, headOid: string | null) {
  const head = headOid ? deps.commitRepo.findInRepository(repositoryId, headOid) : null;
  return deps.repoStore.committedTree({ repositoryId, ref: branch, treeOid: head?.treeOid ?? EMPTY_TREE_OID });
}

function repositoryForRequest(repositoryService: RepositoryService, request: FastifyRequest, id: string) {
  return repositoryService.get(id, organizationIdOf(request));
}

/**
 * Registers the merge request HTTP routes on the Fastify app. Serves `GET
 * /api/repos/:id/merge-requests`, `GET /api/merge-requests/:id`, `POST
 * /api/repos/:id/merge-requests`, `POST /api/merge-requests/:id/decisions` and 3 more.
 */
export function registerMergeRequestRoutes(app: FastifyInstance, deps: MRDeps): void {
  app.get('/api/repos/:id/merge-requests', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repositoryForRequest(deps.repositoryService, request, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    }
    const parsed = parseQuery(reply, MergeRequestListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { status } = parsed.data;
    const list =
      status === 'closed'
        ? [...deps.mrRepo.listAll(id)].filter((mr) => mr.status !== 'open')
        : status === 'all'
          ? deps.mrRepo.listAll(id)
          : deps.mrRepo.listOpen(id);
    return reply.send(list);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id/merge-requests',
    summary: 'List merge requests (filtered by ?status=open|closed|all)',
    tags: ['merge-requests'],
    query: MergeRequestListQuerySchema,
  });

  app.get('/api/merge-requests/:id', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const mr = deps.mrRepo.findById(id);
    if (!mr) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    if (!repositoryForRequest(deps.repositoryService, request, mr.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    return reply.send({
      mr,
      approvals: deps.mrRepo.listApprovals(id),
      comments: deps.mrRepo.listComments(id),
    });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/merge-requests/:id',
    summary: 'Fetch a merge request with approvals + comments',
    tags: ['merge-requests'],
  });

  app.get('/api/merge-requests/:id/diff', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const mr = deps.mrRepo.findById(parsedParams.data.id);
    if (!mr || !repositoryForRequest(deps.repositoryService, request, mr.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    const source = deps.commitRepo.findInRepository(mr.repositoryId, mr.sourceCommitOid);
    if (!source) return reply.code(404).send(COMMIT_NOT_FOUND);
    // A merge fast-forwards the target onto the source, so a merged request is diffed against the
    // tree its target had before the merge; any other against the target's head as it is now.
    let base: MergeRequestDiff['base'];
    if (mr.status === 'merged') {
      const treeOid = deps.mrRepo.mergeBaseTreeOf(mr.id, mr.repositoryId);
      if (!treeOid) {
        return reply.code(409).send({
          error: { code: 'MERGE_BASE_UNAVAILABLE', message: 'this merge request merged before its base was recorded, so its diff cannot be rebuilt' },
        });
      }
      base = { ref: mr.targetBranch, commitOid: null, treeOid };
    } else {
      const target = deps.branchRepo.findByName(mr.repositoryId, mr.targetBranch);
      if (!target) {
        return reply.code(422).send({
          error: { code: 'TARGET_BRANCH_MISSING', message: `target branch '${mr.targetBranch}' does not exist` },
        });
      }
      const head = target.headCommitOid ? deps.commitRepo.findInRepository(mr.repositoryId, target.headCommitOid) : null;
      base = { ref: mr.targetBranch, commitOid: head?.oid ?? null, treeOid: head?.treeOid ?? EMPTY_TREE_OID };
    }
    const baseFiles = deps.repoStore.committedTree({ repositoryId: mr.repositoryId, ref: mr.targetBranch, treeOid: base.treeOid });
    const headFiles = deps.repoStore.committedTree(source);
    if (!baseFiles || !headFiles) {
      return reply.code(409).send({
        error: { code: 'COMMIT_TREE_UNAVAILABLE', message: 'the files of a commit this diff compares were not recorded and its branch has changed since' },
      });
    }
    const { files, truncated } = diffTrees(baseFiles, headFiles, (oid, maxBytes) => deps.repoStore.readBlob(oid, maxBytes));
    const diff: MergeRequestDiff = {
      mergeRequestId: mr.id,
      base,
      head: { commitOid: source.oid, treeOid: source.treeOid },
      files,
      truncated,
    };
    return reply.send(diff);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/merge-requests/:id/diff',
    summary: "Diff a merge request's source commit against the target it merges onto (file list and unified hunks)",
    tags: ['merge-requests'],
  });

  app.get('/api/merge-requests/:id/capability-sync', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const mr = deps.mrRepo.findById(parsedParams.data.id);
    const organizationId = organizationIdOf(request);
    if (!mr || !organizationId || !deps.repositoryService.get(mr.repositoryId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    // A merged or closed request moves nothing any more.
    if (mr.status !== 'open') return reply.send({ changes: [], refusals: [] });
    const source = deps.commitRepo.findInRepository(mr.repositoryId, mr.sourceCommitOid);
    const sourceFiles = source ? deps.repoStore.committedTree(source) : null;
    if (!sourceFiles) return reply.code(409).send({ error: { code: 'COMMIT_TREE_UNAVAILABLE', message: 'the files of the source commit were not recorded' } });
    const target = deps.branchRepo.findByName(mr.repositoryId, mr.targetBranch);
    const plan = deps.capabilitySync.planSync({
      organizationId,
      repositoryId: mr.repositoryId,
      branch: mr.targetBranch,
      before: target ? committedFilesOf(deps, mr.repositoryId, mr.targetBranch, target.headCommitOid) : {},
      after: sourceFiles,
    });
    return reply.send(syncPreview(plan));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/merge-requests/:id/capability-sync',
    summary: 'What merging would do to the capabilities bound to files of the target branch: new versions, and refusals that block the merge',
    tags: ['merge-requests'],
  });

  app.post('/api/repos/:id/merge-requests', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, OpenMRSchema, request.body);
    if (!parsed.ok) return;
    const repo = repositoryForRequest(deps.repositoryService, request, id);
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    if (parsed.data.sourceBranch === parsed.data.targetBranch) {
      return reply.code(422).send({ error: { code: 'SAME_TARGET', message: 'source and target branches must differ' } });
    }
    if (!deps.commitRepo.findInRepository(id, parsed.data.sourceCommitOid)) {
      return reply.code(404).send(COMMIT_NOT_FOUND);
    }
    const source = deps.branchRepo.findByName(id, parsed.data.sourceBranch);
    if (!source) {
      return reply.code(404).send({
        error: { code: 'NOT_FOUND', message: `source branch '${parsed.data.sourceBranch}' does not exist` },
      });
    }
    // Reviewers approve the source commit, so it must be work the source branch actually carries.
    if (
      source.headCommitOid === null ||
      !deps.commitRepo.isAncestor(id, parsed.data.sourceCommitOid, source.headCommitOid)
    ) {
      return reply.code(422).send({
        error: {
          code: 'SOURCE_COMMIT_NOT_ON_BRANCH',
          message: `commit ${parsed.data.sourceCommitOid} is not on source branch '${parsed.data.sourceBranch}'`,
        },
      });
    }
    const userId = request.userId ?? 'system';
    const mr = deps.mrRepo.create({
      repositoryId: id,
      title: parsed.data.title,
      description: parsed.data.description ?? null,
      sourceBranch: parsed.data.sourceBranch,
      targetBranch: parsed.data.targetBranch,
      sourceCommitOid: parsed.data.sourceCommitOid,
      authorId: userId,
      requestedReviewers: parsed.data.requestedReviewers,
    });
    return reply.code(201).send(mr);
  });

  app.post('/api/merge-requests/:id/decisions', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, DecisionSchema, request.body);
    if (!parsed.ok) return;
    const mr = deps.mrRepo.findById(id);
    if (!mr) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    if (!repositoryForRequest(deps.repositoryService, request, mr.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    if (mr.status !== 'open') {
      return reply.code(422).send({ error: { code: 'INVALID_STATUS', message: 'merge request is not open' } });
    }
    const userId = request.userId ?? 'system';
    if (userId === mr.authorId) {
      return reply.code(422).send({ error: { code: 'SELF_DECISION', message: 'author cannot review their own merge request' } });
    }
    let comment = null as null | ReturnType<typeof deps.mrRepo.addComment>;
    if (parsed.data.comment && parsed.data.comment.trim() !== '') {
      comment = deps.mrRepo.addComment({
        mergeRequestId: id,
        authorId: userId,
        path: parsed.data.path ?? null,
        body: parsed.data.comment,
      });
    }
    const decision = deps.mrRepo.decide(id, { userId, decision: parsed.data.decision }, comment);
    return reply.send(decision);
  });

  app.post('/api/merge-requests/:id/comments', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CommentSchema, request.body);
    if (!parsed.ok) return;
    const mr = deps.mrRepo.findById(id);
    if (!mr) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    if (!repositoryForRequest(deps.repositoryService, request, mr.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    const userId = request.userId ?? 'system';
    const comment = deps.mrRepo.addComment({
      mergeRequestId: id,
      authorId: userId,
      path: parsed.data.path ?? null,
      body: parsed.data.body,
    });
    return reply.code(201).send(comment);
  });

  app.post('/api/merge-requests/:id/merge', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, MergeSchema, request.body ?? {});
    if (!parsed.ok) return;
    const mr = deps.mrRepo.findById(id);
    const organizationId = organizationIdOf(request);
    const repo = mr && organizationId ? deps.repositoryService.get(mr.repositoryId, organizationId) : null;
    if (!mr || !organizationId || !repo) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    if (mr.status !== 'open') {
      return reply.code(422).send({ error: { code: 'INVALID_STATUS', message: `merge request is ${mr.status}, not open` } });
    }
    if (parsed.data.mergeCommitOid !== undefined && parsed.data.mergeCommitOid !== mr.sourceCommitOid) {
      return reply.code(422).send({
        error: {
          code: 'COMMIT_NOT_REVIEWED',
          message: `a merge lands the reviewed source commit ${mr.sourceCommitOid}; open a new merge request to merge a different commit`,
        },
      });
    }
    const target = deps.branchRepo.findByName(mr.repositoryId, mr.targetBranch);
    if (!target) {
      return reply.code(422).send({
        error: { code: 'TARGET_BRANCH_MISSING', message: `target branch '${mr.targetBranch}' does not exist` },
      });
    }
    const refusal = reviewGate(mr, deps.mrRepo.listApprovals(id), repo.minApprovers, organizationId, deps.voterRole);
    if (refusal) return reply.code(422).send({ error: refusal });
    const source = deps.commitRepo.findInRepository(mr.repositoryId, mr.sourceCommitOid);
    if (!source) return reply.code(404).send(COMMIT_NOT_FOUND);
    // Moving the target onto a commit that does not descend from its head would drop the target's
    // newer commits without anyone reviewing their removal.
    if (target.headCommitOid !== null && !deps.commitRepo.isAncestor(mr.repositoryId, target.headCommitOid, source.oid)) {
      return reply.code(409).send({
        error: {
          code: 'NOT_FAST_FORWARD',
          message: `target branch '${mr.targetBranch}' has moved past the source commit; rebase the source onto it and open a new merge request`,
        },
      });
    }
    if (repo.requireSignedReleases) {
      const { failure } = verifyCommitSignature(source, organizationId, deps.signingKeyRepo);
      if (failure) return reply.code(422).send(unsignedCommitError(source.oid, failure));
    }
    const sourceFiles = deps.repoStore.committedTree(source);
    if (!sourceFiles) {
      return reply.code(409).send({
        error: {
          code: 'COMMIT_TREE_UNAVAILABLE',
          message: `the files of commit ${source.oid} were not recorded and its branch has changed since; commit the change again and open a new merge request`,
        },
      });
    }
    // A branch only a merge may move carries its head commit's files, so its files are replaced.
    // Any other target may hold staged files no commit has: merging over them would drop them.
    const targetHead = target.headCommitOid ? deps.commitRepo.findInRepository(mr.repositoryId, target.headCommitOid) : null;
    const targetCommittedTree = targetHead?.treeOid ?? EMPTY_TREE_OID;
    const keepsStagedFiles = !branchMovesOnlyByMerge(repo, target);
    // A bound file the capability could not take blocks the merge, so the target never holds it.
    const syncPlan = deps.capabilitySync.planSync({
      organizationId,
      repositoryId: mr.repositoryId,
      branch: mr.targetBranch,
      before: deps.repoStore.committedTree({ repositoryId: mr.repositoryId, ref: mr.targetBranch, treeOid: targetCommittedTree }),
      after: sourceFiles,
    });
    if (syncPlan.refusals.length > 0) return reply.code(422).send(capabilitySyncRefusal(syncPlan));
    let merged: MergeRequest | null;
    try {
      merged = deps.mrRepo.completeMerge(
        {
          id,
          repositoryId: mr.repositoryId,
          targetBranch: mr.targetBranch,
          expectedTargetHead: target.headCommitOid,
          commitOid: source.oid,
          baseTreeOid: targetCommittedTree,
        },
        () => {
          if (keepsStagedFiles && deps.repoStore.workingTreeOid(mr.repositoryId, mr.targetBranch) !== targetCommittedTree) {
            throw new TargetHasUncommittedChangesError();
          }
          deps.repoStore.checkoutTree(mr.repositoryId, mr.targetBranch, sourceFiles);
          deps.capabilitySync.applySync(syncPlan, { commitOid: source.oid, actorId: actingMemberId(request), mergeRequestId: mr.id });
        },
      );
    } catch (err) {
      if (!(err instanceof TargetHasUncommittedChangesError)) throw err;
      return reply.code(409).send({
        error: {
          code: 'TARGET_HAS_UNCOMMITTED_CHANGES',
          message: `target branch '${mr.targetBranch}' has staged files no commit holds; commit or unstage them, then merge`,
        },
      });
    }
    if (!merged) {
      return reply.code(409).send({
        error: { code: 'MERGE_CONFLICT', message: 'the merge request or its target branch changed while merging; reload and retry' },
      });
    }
    return reply.send(merged);
  });

  app.post('/api/merge-requests/:id/close', async (request, reply) => {
    const parsedParams = parseParams(reply, MergeRequestParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const mr = deps.mrRepo.findById(id);
    if (!mr) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    if (!repositoryForRequest(deps.repositoryService, request, mr.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
    const updated = deps.mrRepo.close(id, mr.repositoryId);
    if (!updated) {
      return reply.code(422).send({ error: { code: 'INVALID_STATUS', message: `merge request is ${mr.status}, not open` } });
    }
    return reply.send(updated);
  });
}
