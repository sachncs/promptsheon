import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EMPTY_TREE_OID, type RepoStore } from '../repos/repo-store.js';
import type { BranchRepo } from '../repos/branch.js';
import { CommitRepo } from '../repos/commit.js';
import { branchMovesOnlyByMerge, protectedBranchRefusal, type RepositoryService } from '../application/repository-service.js';
import type { CapabilityBindingService } from '../application/capability-binding-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import { actingMemberId, organizationIdOf } from '../middleware/org-context.js';
import { capabilitySyncRefusal } from './capability-binding.js';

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
  /** Checks a commit against the capabilities bound to the branch's files, and makes their versions with it. */
  capabilitySync: Pick<CapabilityBindingService, 'planSync' | 'commitWithSync'>;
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
      return reply.code(409).send(protectedBranchRefusal(branch.name));
    }

    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'repository not found' } });

    // Oids are global: a parent from another repository would graft a foreign (possibly another
    // organization's) commit into this repository's history.
    if (parsed.data.parents?.some((oid) => !deps.commitRepo.findInRepository(id, oid))) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'parent commit not found' } });
    }

    // A bound file the capability could not take refuses the commit, so the branch never holds it.
    const head = branch.headCommitOid ? deps.commitRepo.findInRepository(id, branch.headCommitOid) : null;
    const syncPlan = deps.capabilitySync.planSync({
      organizationId,
      repositoryId: id,
      branch: branch.name,
      before: deps.repoStore.committedTree({ repositoryId: id, ref: branch.name, treeOid: head?.treeOid ?? EMPTY_TREE_OID }),
      after: deps.repoStore.workingTree(id, parsed.data.ref),
    });
    if (syncPlan.refusals.length > 0) return reply.code(422).send(capabilitySyncRefusal(syncPlan));

    const authorId = request.userId ?? 'system';
    const parents = parsed.data.parents && parsed.data.parents.length > 0
      ? parsed.data.parents
      : branch.headCommitOid
        ? [branch.headCommitOid]
        : [];

    const commit = deps.capabilitySync.commitWithSync(syncPlan, actingMemberId(request), () => {
      const { treeOid } = deps.repoStore.pinTree(id, parsed.data.ref);
      const created = deps.commitRepo.create({
        repositoryId: id,
        ref: parsed.data.ref,
        treeOid,
        parents,
        authorId,
        message: parsed.data.message,
      });
      deps.branchRepo.setHead(id, parsed.data.ref, created.oid);
      return created;
    });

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
