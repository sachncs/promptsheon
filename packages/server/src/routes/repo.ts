import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  RepositoryCreateInput,
  RepositoryUpdateInput,
  Tag,
} from '@promptsheon/shared';
import { BranchNameSchema } from '@promptsheon/shared';
import { RepositoryExistsError } from '../repos/repo.js';
import type { BranchRepo } from '../repos/branch.js';
import type { TagRepo } from '../repos/tag.js';
import type { CommitRepo } from '../repos/commit.js';
import type { RepoStore } from '../repos/repo-store.js';
import type { SigningKeyRepo } from '../repos/signing-key.js';
import { unsignedCommitError, verifyCommitSignature } from './signing.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import type { FastifyRequest } from 'fastify';
import { branchMovesOnlyByMerge, type RepositoryService } from '../application/repository-service.js';
import { organizationIdOf } from '../middleware/org-context.js';
import type { AuditChain, AuditEntryInput } from '../audit/chain.js';

const CreateRepoSchema = z.object({
  workspaceId: z.string().uuid(),
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(60).regex(/^[a-z0-9-]+$/).optional(),
  description: z.string().max(500).optional(),
  defaultBranch: z.string().min(1).max(60).optional(),
  visibility: z.enum(['private', 'internal', 'public']).optional(),
  minApprovers: z.number().int().min(0).max(10).optional(),
  requireSignedReleases: z.boolean().optional(),
}) satisfies z.ZodType<RepositoryCreateInput>;

const UpdateRepoSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(500).nullable().optional(),
  defaultBranch: z.string().min(1).max(60).optional(),
  visibility: z.enum(['private', 'internal', 'public']).optional(),
  minApprovers: z.number().int().min(0).max(10).optional(),
  requireSignedReleases: z.boolean().optional(),
}) satisfies z.ZodType<RepositoryUpdateInput>;

/**
 * The repository settings a PATCH may change, in the order an audit entry lists them. The
 * description is free text, so an entry notes that it changed without copying it.
 */
const AUDITED_SETTINGS = ['name', 'defaultBranch', 'visibility', 'minApprovers', 'requireSignedReleases'] as const satisfies ReadonlyArray<keyof RepositoryUpdateInput>;

const CreateBranchSchema = z.object({
  name: BranchNameSchema,
  fromBranch: z.string().optional(),
  headCommitOid: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

const CreateTagSchema = z.object({
  name: z.string().min(1).max(120).regex(/^v?[0-9A-Za-z._-]+$/),
  commitOid: z.string().regex(/^[a-f0-9]{64}$/),
  message: z.string().max(500).optional(),
});

const ListRepositoriesQuerySchema = z.object({
  workspaceId: z.string().uuid(),
});

const RepositoryParamsSchema = z.object({
  id: z.string().uuid(),
});

const RepositoryBranchParamsSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
});

const RepositoryTagParamsSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
});

/** Collaborators injected into the repo route registration. */
export interface RepoDeps {
  repositoryService: RepositoryService;
  branchRepo: BranchRepo;
  tagRepo: TagRepo;
  /** Resolves caller-supplied commit oids within the repository the request names. */
  commitRepo: CommitRepo;
  /** Verifies a commit's signature before it is tagged in a repository that requires signed releases. */
  signingKeyRepo: Pick<SigningKeyRepo, 'findByIdInOrg'>;
  /** Gives a new branch its head commit's files. */
  repoStore: Pick<RepoStore, 'committedTree' | 'checkoutTree'>;
  /** Records each settings change; the change and its entry commit together. */
  auditChain: AuditChain;
}

const COMMIT_NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'commit not found' } } as const;

/** The caller's organization, a member's or an agent credential's; null refuses every repository. */
function orgId(request: FastifyRequest): string | null {
  return organizationIdOf(request);
}

/**
 * The audit entry for a tag made or removed in a repository: it names the tag and the commit it
 * pointed to, so the log shows what was released or unreleased, not only that a tag changed.
 */
function tagAuditEntry(
  action: 'repo.tag_create' | 'repo.tag_delete',
  userId: string,
  organizationId: string | null,
  repositoryId: string,
  tag: Pick<Tag, 'name' | 'commitOid'>,
): AuditEntryInput {
  return {
    userId,
    action,
    resource: 'repository',
    details: JSON.stringify({ name: tag.name, commitOid: tag.commitOid }),
    resourceKind: 'repository',
    resourceId: repositoryId,
    ...(organizationId ? { organizationId } : {}),
  };
}

function repositoryForRequest(repositoryService: RepositoryService, request: FastifyRequest, id: string) {
  return repositoryService.get(id, orgId(request));
}

/**
 * Registers the repo HTTP routes on the Fastify app. Serves `GET /api/repos`, `GET /api/repos/:id`,
 * `POST /api/repos`, `PATCH /api/repos/:id` and 6 more.
 */
export function registerRepoRoutes(app: FastifyInstance, deps: RepoDeps): void {
  app.get('/api/repos', async (request, reply) => {
    const parsed = parseQuery(reply, ListRepositoriesQuerySchema, request.query);
    if (!parsed.ok) return;
    const { workspaceId } = parsed.data;
    const organizationId = orgId(request);
    const repos = deps.repositoryService.listByWorkspace(workspaceId, organizationId);
    if (!repos) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'workspace not found' } });
    return reply.send(repos);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos',
    summary: 'List repositories in a workspace',
    tags: ['repos'],
    query: ListRepositoriesQuerySchema,
  });

  app.get('/api/repos/:id', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const repo = deps.repositoryService.get(id, orgId(request));
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    return reply.send(repo);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id',
    summary: 'Fetch a single repository',
    tags: ['repos'],
    params: RepositoryParamsSchema,
  });

  app.post('/api/repos', async (request, reply) => {
    const parsed = parseBody(reply, CreateRepoSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = orgId(request);
    let repo;
    try {
      repo = deps.repositoryService.create(parsed.data, organizationId);
      if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'workspace not found' } });
    } catch (err) {
      if (err instanceof RepositoryExistsError) {
        return reply.code(409).send({ error: { code: 'REPO_EXISTS', message: err.message } });
      }
      throw err;
    }
    deps.branchRepo.create({
      repositoryId: repo.id,
      name: repo.defaultBranch,
      headCommitOid: null,
      isProtected: true,
    });
    return reply.code(201).send(repo);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/repos',
    summary: 'Create a repository (auto-creates the default branch)',
    tags: ['repos'],
    body: CreateRepoSchema,
  });

  app.patch('/api/repos/:id', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, UpdateRepoSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = orgId(request);
    // The settings and their audit entry commit together. The default branch, the approvals a
    // merge needs and whether releases must be signed are the repository's protections, so the
    // entry names each setting that changed with its old and new value.
    const outcome = deps.auditChain.recordChange(
      () => {
        const before = deps.repositoryService.get(id, organizationId);
        const after = before ? deps.repositoryService.update(id, parsed.data, organizationId) : null;
        return before && after ? { before, after } : null;
      },
      (change) => {
        if (!change || !organizationId) return null;
        const changed = AUDITED_SETTINGS.filter((key) => change.before[key] !== change.after[key]);
        const descriptionChanged = change.before.description !== change.after.description;
        if (changed.length === 0 && !descriptionChanged) return null;
        const details = {
          changed: descriptionChanged ? [...changed, 'description'] : changed,
          from: Object.fromEntries(changed.map((key) => [key, change.before[key]])),
          to: Object.fromEntries(changed.map((key) => [key, change.after[key]])),
        };
        return {
          userId: request.userId ?? 'system',
          action: 'repo.settings_update',
          resource: 'repository',
          details: JSON.stringify(details),
          resourceKind: 'repository',
          resourceId: id,
          organizationId,
        };
      },
    );
    if (!outcome) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    return reply.send(outcome.after);
  });
  registerRouteDoc({
    method: 'patch',
    path: '/api/repos/:id',
    summary: 'Update repository settings',
    tags: ['repos'],
    params: RepositoryParamsSchema,
    body: UpdateRepoSchema,
  });

  app.get('/api/repos/:id/branches', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repositoryForRequest(deps.repositoryService, request, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    }
    return reply.send(deps.branchRepo.list(id));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id/branches',
    summary: 'List branches',
    tags: ['branches'],
    params: RepositoryParamsSchema,
  });

  app.post('/api/repos/:id/branches', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CreateBranchSchema, request.body);
    if (!parsed.ok) return;
    const repo = repositoryForRequest(deps.repositoryService, request, id);
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    const parent = parsed.data.fromBranch
      ? deps.branchRepo.findByName(id, parsed.data.fromBranch)
      : null;
    if (parsed.data.fromBranch && !parent) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: `branch '${parsed.data.fromBranch}' not found` } });
    }
    const headOid = parsed.data.headCommitOid ?? parent?.headCommitOid ?? null;
    // Oids are global, so a caller-supplied head must be proven to be this repository's commit.
    const headCommit = headOid ? deps.commitRepo.findInRepository(id, headOid) : null;
    if (headOid && !headCommit) return reply.code(404).send(COMMIT_NOT_FOUND);
    // Like git, a new branch starts with its head commit's files, not the source branch's staged ones.
    const files = headCommit ? deps.repoStore.committedTree(headCommit) : {};
    if (!files) {
      return reply.code(409).send({
        error: {
          code: 'COMMIT_TREE_UNAVAILABLE',
          message: `the files of commit ${headOid} were not recorded and its branch has changed since; start the branch from a later commit`,
        },
      });
    }
    const existing = deps.branchRepo.findByName(id, parsed.data.name);
    if (existing) return reply.code(409).send({ error: { code: 'EXISTS', message: 'branch already exists' } });
    const branch = deps.branchRepo.create(
      { repositoryId: id, name: parsed.data.name, headCommitOid: headOid, isProtected: false },
      () => deps.repoStore.checkoutTree(id, parsed.data.name, files),
    );
    return reply.code(201).send(branch);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/repos/:id/branches',
    summary: 'Create a branch',
    tags: ['branches'],
    params: RepositoryParamsSchema,
    body: CreateBranchSchema,
  });

  app.delete('/api/repos/:id/branches/:name', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryBranchParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id, name } = parsedParams.data;
    const repo = repositoryForRequest(deps.repositoryService, request, id);
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    if (name === repo.defaultBranch) {
      return reply.code(422).send({ error: { code: 'PROTECTED', message: 'cannot delete default branch' } });
    }
    // Deleting a protected branch and recreating it unprotected would move its head with no review.
    const branch = deps.branchRepo.findByName(id, name);
    if (branch && branchMovesOnlyByMerge(repo, branch)) {
      return reply.code(422).send({ error: { code: 'PROTECTED', message: `cannot delete protected branch '${name}'` } });
    }
    const ok = deps.branchRepo.delete(id, name);
    if (!ok) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'branch not found' } });
    return reply.code(204).send();
  });
  registerRouteDoc({
    method: 'delete',
    path: '/api/repos/:id/branches/:name',
    summary: 'Delete a non-default branch',
    tags: ['branches'],
    params: RepositoryBranchParamsSchema,
  });

  app.get('/api/repos/:id/tags', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!repositoryForRequest(deps.repositoryService, request, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    }
    return reply.send(deps.tagRepo.list(id));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id/tags',
    summary: 'List tags',
    tags: ['tags'],
    params: RepositoryParamsSchema,
  });

  app.post('/api/repos/:id/tags', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CreateTagSchema, request.body);
    if (!parsed.ok) return;
    const repo = repositoryForRequest(deps.repositoryService, request, id);
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    const commit = deps.commitRepo.findInRepository(id, parsed.data.commitOid);
    if (!commit) return reply.code(404).send(COMMIT_NOT_FOUND);
    // A tag names a release, so under requireSignedReleases only a validly signed commit is tagged.
    const organizationId = orgId(request);
    if (repo.requireSignedReleases && organizationId) {
      const { failure } = verifyCommitSignature(commit, organizationId, deps.signingKeyRepo);
      if (failure) return reply.code(422).send(unsignedCommitError(commit.oid, failure));
    }
    const taggerId = request.userId ?? 'system';
    // A tag names what is released, so the tag and its audit entry commit together.
    const tag = deps.auditChain.recordChange(
      () => deps.tagRepo.create({
        repositoryId: id,
        name: parsed.data.name,
        commitOid: parsed.data.commitOid,
        message: parsed.data.message ?? null,
        taggerId,
      }),
      (created) => tagAuditEntry('repo.tag_create', taggerId, organizationId, id, created),
    );
    return reply.code(201).send(tag);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/repos/:id/tags',
    summary: 'Tag a commit',
    tags: ['tags'],
    params: RepositoryParamsSchema,
    body: CreateTagSchema,
  });

  app.delete('/api/repos/:id/tags/:name', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryTagParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id, name } = parsedParams.data;
    if (!repositoryForRequest(deps.repositoryService, request, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    }
    // The entry records the commit the tag pointed to, read in the same transaction that removes it.
    const removed = deps.auditChain.recordChange(
      () => {
        const tag = deps.tagRepo.findByName(id, name);
        return tag && deps.tagRepo.delete(id, name) ? tag : null;
      },
      (tag) => tag ? tagAuditEntry('repo.tag_delete', request.userId ?? 'system', orgId(request), id, tag) : null,
    );
    if (!removed) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'tag not found' } });
    return reply.code(204).send();
  });
  registerRouteDoc({
    method: 'delete',
    path: '/api/repos/:id/tags/:name',
    summary: 'Untag a release',
    tags: ['tags'],
    params: RepositoryTagParamsSchema,
  });
}
