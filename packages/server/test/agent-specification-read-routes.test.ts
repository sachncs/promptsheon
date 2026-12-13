import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema, CasStore, type AgentSpecification } from '@promptsheon/shared';
import { AgentSpecificationRepo, type AgentSpecificationRecord } from '../src/repos/agent-specification.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { registerAgentSpecificationRoutes } from '../src/routes/agent-specification.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

const specificationWith = (objective: string): AgentSpecification => AgentSpecificationSchema.parse({
  role: 'Research assistant',
  objective,
  prompt: { system: 'Be precise.' },
  modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  lifecycle: { owner: 'team-research' },
});

/**
 * Behaviour of reading one stored agent specification and its lineage: the
 * record and body as stored, the chain of parents oldest first, and that a
 * specification is reachable only through its own workspace in the caller's
 * organization.
 */
describe('agent specification read routes', () => {
  let db: Database.Database;
  let casPath: string;
  let app: FastifyInstance;
  let repo: AgentSpecificationRepo;
  let ours: SeededOrg;
  let theirs: SeededOrg;
  let root: AgentSpecificationRecord;
  let child: AgentSpecificationRecord;
  let grandchild: AgentSpecificationRecord;

  const read = (workspaceId: string, hash: string, org: SeededOrg = ours) =>
    app.inject({ method: 'GET', url: `/api/workspaces/${workspaceId}/agent-specifications/${hash}`, headers: asMember(org.orgId, 'viewer') });
  const lineage = (workspaceId: string, hash: string, org: SeededOrg = ours) =>
    app.inject({ method: 'GET', url: `/api/workspaces/${workspaceId}/agent-specifications/${hash}/lineage`, headers: asMember(org.orgId, 'viewer') });

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    casPath = await mkdtemp(join(tmpdir(), 'promptsheon-spec-read-'));
    const cas = new CasStore(casPath);
    await cas.init();
    repo = new AgentSpecificationRepo(db, cas);
    root = await repo.create({ workspaceId: ours.workspaceId, specification: specificationWith('First answer.'), author: 'alice', changeReason: 'initial' });
    child = await repo.create({ workspaceId: ours.workspaceId, specification: specificationWith('Second answer.'), author: 'bob', changeReason: 'tighten', parentHash: root.hash });
    grandchild = await repo.create({ workspaceId: ours.workspaceId, specification: specificationWith('Third answer.'), author: 'carol', changeReason: 'cite', parentHash: child.hash });
    app = await memberApp((instance) => registerAgentSpecificationRoutes(instance, { repo, workspaceRepo: new WorkspaceRepo(db) }));
  });

  afterEach(async () => {
    await app.close();
    db.close();
    await rm(casPath, { recursive: true, force: true });
  });

  describe('GET /api/workspaces/:workspaceId/agent-specifications/:hash', () => {
    it('returns the stored record with the specification it hashes to', async () => {
      const response = await read(ours.workspaceId, child.hash);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        hash: child.hash,
        workspaceId: ours.workspaceId,
        schemaVersion: child.schemaVersion,
        parentHash: root.hash,
        author: 'bob',
        changeReason: 'tighten',
        status: 'draft',
        createdAt: child.createdAt,
        publishedAt: null,
        specification: JSON.parse(JSON.stringify(specificationWith('Second answer.'))),
      });
    });

    it('answers 404 for a hash the workspace does not hold', async () => {
      const response = await read(ours.workspaceId, 'f'.repeat(64));
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String) } });
    });

    it('never shows another organization\'s specification, through either workspace', async () => {
      const foreign = await repo.create({ workspaceId: theirs.workspaceId, specification: specificationWith('Their secret.'), author: 'eve', changeReason: 'theirs' });

      const viaOurs = await read(ours.workspaceId, foreign.hash);
      const viaTheirs = await read(theirs.workspaceId, foreign.hash);

      expect(viaOurs.statusCode).toBe(404);
      expect(viaTheirs.statusCode).toBe(404);
      expect(viaTheirs.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'workspace not found' } });
      expect(viaOurs.body + viaTheirs.body).not.toContain('Their secret.');
    });

    it('rejects a hash that is not 64 lowercase hex characters and a workspace id that is not a UUID', async () => {
      for (const [workspaceId, hash] of [[ours.workspaceId, 'abc'], [ours.workspaceId, child.hash.toUpperCase()], ['not-a-uuid', child.hash]] as const) {
        const response = await read(workspaceId, hash);
        expect(response.statusCode, `${workspaceId}/${hash}`).toBe(422);
        expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      }
    });

    it('refuses a caller with no organization context', async () => {
      const response = await app.inject({ method: 'GET', url: `/api/workspaces/${ours.workspaceId}/agent-specifications/${child.hash}` });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain('Second answer.');
    });
  });

  describe('GET /api/workspaces/:workspaceId/agent-specifications/:hash/lineage', () => {
    it('lists the specification and every ancestor, oldest first, without their bodies', async () => {
      const response = await lineage(ours.workspaceId, grandchild.hash, ours);

      expect(response.statusCode).toBe(200);
      const items = response.json<{ items: Array<Record<string, unknown>> }>().items;
      expect(items.map((item) => [item['hash'], item['parentHash'], item['author']])).toEqual([
        [root.hash, null, 'alice'],
        [child.hash, root.hash, 'bob'],
        [grandchild.hash, child.hash, 'carol'],
      ]);
      expect(items.every((item) => !('specification' in item))).toBe(true);
    });

    it('lists only the root for a specification with no parent', async () => {
      const response = await lineage(ours.workspaceId, root.hash, ours);
      expect(response.json()).toEqual({ items: [expect.objectContaining({ hash: root.hash, parentHash: null })] });
    });

    it('answers 404 for an unknown hash and for another organization\'s specification', async () => {
      const foreign = await repo.create({ workspaceId: theirs.workspaceId, specification: specificationWith('Their lineage.'), author: 'eve', changeReason: 'theirs' });
      for (const [workspaceId, hash] of [[ours.workspaceId, 'e'.repeat(64)], [ours.workspaceId, foreign.hash], [theirs.workspaceId, foreign.hash]] as const) {
        const response = await lineage(workspaceId, hash, ours);
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe('NOT_FOUND');
      }
    });

    it('rejects a malformed hash', async () => {
      const response = await lineage(ours.workspaceId, 'not-a-hash', ours);
      expect(response.statusCode).toBe(422);
    });
  });
});
