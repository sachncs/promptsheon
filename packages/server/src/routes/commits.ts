import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RepoStore } from '../repos/repo-store.js';
import type { BranchRepo } from '../repos/branch.js';
import { CommitRepo } from '../repos/commit.js';
import { branchMovesOnlyByMerge, type RepositoryService } from '../application/repository-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import { organizationIdOf } from '../middleware/org-context.js';

const CreateCommitSchema = z.object({
  ref: z.string().min(1),
  message: z.string().min(1).max(500),
  parents: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
});

const ListCommitsQuerySchema = z.object({
  ref: z.string().min(1).max(200),
});
const RepositoryParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const CommitParamsSchema = z.object({ oid: z.string().trim().min(1).max(200) });

/** Collaborators injected into the commit route registration. */
export interface CommitDeps {
  repositoryService: RepositoryService;
  branchRepo: BranchRepo;
  repoStore: RepoStore;
  commitRepo: CommitRepo;
}

/** The refusal for a direct commit to a branch that only a reviewed merge may move. */
function protectedBranchError(branch: string) {
  return {
    error: {
      code: 'PROTECTED_BRANCH',
      message: `branch '${branch}' is protected: commit to another branch and merge it through an approved merge request`,
    },
  } as const;
}

function repositoryForRequest(repositoryService: RepositoryService, request: FastifyRequest, id: string) {
  return repositoryService.get(id, organizationIdOf(request));
}

/**
 * Registers the commit HTTP routes on the Fastify app. Serves `POST /api/repos/:id/commits`, `GET
 * /api/commits/:oid`, `GET /api/repos/:id/commits`.
 */
export function registerCommitRoutes(app: FastifyInstance, deps: CommitDeps): void {
  app.post('/api/repos/:id/commits', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, CreateCommitSchema, request.body);
    if (!parsed.ok) return;
    const repo = repositoryForRequest(deps.repositoryService, request, id);
    if (!repo) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });

    const branch = deps.branchRepo.findByName(id, parsed.data.ref);
    if (!branch) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'ref not found' } });
    }
    if (branchMovesOnlyByMerge(repo, branch)) {
      return reply.code(409).send(protectedBranchError(branch.name));
    }

    const { treeOid } = deps.repoStore.pinTree(id, parsed.data.ref);
    const authorId =
      request.userId ?? 'system';

    // Oids are global: a parent from another repository would graft a foreign (possibly another
    // organization's) commit into this repository's history.
    if (parsed.data.parents?.some((oid) => !deps.commitRepo.findInRepository(id, oid))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'parent commit not found' } });
    }

    const parents = parsed.data.parents && parsed.data.parents.length > 0
      ? parsed.data.parents
      : branch.headCommitOid
        ? [branch.headCommitOid]
        : [];

    const commit = deps.commitRepo.create({
      repositoryId: id,
      ref: parsed.data.ref,
      treeOid,
      parents,
      authorId,
      message: parsed.data.message,
    });

    deps.branchRepo.setHead(id, parsed.data.ref, commit.oid);

    return reply.code(201).send(commit);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/repos/:id/commits',
    summary: 'Pin the working tree and create a commit',
    tags: ['commits'],
    params: z.object({ id: z.string().uuid() }),
    body: CreateCommitSchema,
  });

  app.get('/api/commits/:oid', async (request, reply) => {
    const parsedParams = parseParams(reply, CommitParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { oid } = parsedParams.data;
    const commit = deps.commitRepo.findByOid(oid);
    if (!commit) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'commit not found' } });
    if (!repositoryForRequest(deps.repositoryService, request, commit.repositoryId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'commit not found' } });
    }
    return reply.send(commit);
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/commits/:oid',
    summary: 'Fetch a commit by oid',
    tags: ['commits'],
  });

  app.get('/api/repos/:id/commits', async (request, reply) => {
    const parsedParams = parseParams(reply, RepositoryParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseQuery(reply, ListCommitsQuerySchema, request.query);
    if (!parsed.ok) return;
    const { ref } = parsed.data;
    if (!repositoryForRequest(deps.repositoryService, request, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
    }
    return reply.send(deps.commitRepo.listForRef(id, ref));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/repos/:id/commits',
    summary: 'List commits for a ref',
    tags: ['commits'],
    query: ListCommitsQuerySchema,
  });
}
