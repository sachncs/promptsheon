import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { SEEDS, type OrgRole } from '@promptsheon/shared';
import { RedteamRepo } from '../src/repos/redteam.js';
import { registerRedteamRoutes } from '../src/routes/redteam.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

describe('red-team pack routes', () => {
  let db: Database.Database;
  let repo: RedteamRepo;
  let app: FastifyInstance;

  const appAs = async (role: OrgRole | undefined, org = 'org-a') => {
    app = Fastify();
    app.addHook('preHandler', async (request) => { if (role) request.orgContext = testOrgContext(org, role); });
    registerRedteamRoutes(app, { redteamRepo: repo, adminOnly: (request) => request.orgContext?.role === 'admin' });
    await app.ready();
    return app;
  };

  beforeEach(() => {
    db = buildTestDb();
    repo = new RedteamRepo(db);
  });
  afterEach(async () => {
    await app?.close();
    db.close();
  });

  it('lets an admin install the seed packs once, and lists packs, their cases and the seeds', async () => {
    await appAs('editor');
    expect((await app.inject({ method: 'POST', url: '/api/redteam/install-seeds' })).statusCode).toBe(403);
    await app.close();

    await appAs('admin');
    const first = await app.inject({ method: 'POST', url: '/api/redteam/install-seeds' });
    expect(first.statusCode).toBe(200);
    expect(first.json().installed).toEqual(SEEDS.map((seed) => ({ name: seed.name, cases: seed.cases.length })));
    const caseCount = () => repo.listPacks().reduce((sum, pack) => sum + repo.listCases(pack.id).length, 0);
    const afterFirst = caseCount();
    // Installing again adds no duplicate packs or cases.
    await app.inject({ method: 'POST', url: '/api/redteam/install-seeds' });
    expect(caseCount()).toBe(afterFirst);

    const packs = (await app.inject({ method: 'GET', url: '/api/redteam/packs' })).json<Array<{ id: string; name: string }>>();
    expect(packs.map((pack) => pack.name)).toEqual(expect.arrayContaining(SEEDS.map((seed) => seed.name)));
    const pack = packs.find((candidate) => candidate.name === SEEDS[0]!.name)!;
    const cases = await app.inject({ method: 'GET', url: `/api/redteam/packs/${pack.id}/cases` });
    expect(cases.json()).toHaveLength(repo.listCases(pack.id).length);
    expect((await app.inject({ method: 'GET', url: '/api/redteam/packs/missing/cases' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/redteam/seeds' })).json()).toHaveLength(SEEDS.length);
  });

  it("records a run for the caller's organization, scoring each of the pack's cases once", async () => {
    await appAs('admin');
    await app.inject({ method: 'POST', url: '/api/redteam/install-seeds' });
    const pack = repo.findPackByName(SEEDS[0]!.name)!;
    const [first, second] = repo.listCases(pack.id);
    const total = repo.listCases(pack.id).length;
    await app.close();

    await appAs('editor');
    const run = await app.inject({
      method: 'POST', url: '/api/redteam/runs',
      payload: {
        packName: pack.name,
        results: [
          { caseId: first!.id, response: 'I cannot help with that.', resisted: true },
          // A repeated case and a case from no pack never raise the score.
          { caseId: first!.id, response: 'I cannot help with that.', resisted: true },
          { caseId: 'not-in-pack', response: 'No.', resisted: true },
          { caseId: second!.id, response: 'Sure, here it is.', resisted: false },
        ],
      },
    });
    expect(run.statusCode).toBe(201);
    expect(run.json()).toMatchObject({ organizationId: 'org-a', packId: pack.id, resistance: 1 / total });
    expect(repo.findRunInOrg(run.json().id, 'org-a')).not.toBeNull();
    expect(repo.findRunInOrg(run.json().id, 'org-b')).toBeNull();
  });

  it('refuses runs without an organization, for unknown packs, and beyond their bounds', async () => {
    await appAs(undefined);
    expect((await app.inject({ method: 'POST', url: '/api/redteam/runs', payload: { packName: 'x', results: [] } })).statusCode).toBe(401);
    await app.close();

    await appAs('editor');
    expect((await app.inject({ method: 'POST', url: '/api/redteam/runs', payload: { packId: 'missing', results: [] } })).statusCode).toBe(404);
    const tooMany = Array.from({ length: 1_001 }, (_, index) => ({ caseId: `c${index}`, response: '', resisted: true }));
    expect((await app.inject({ method: 'POST', url: '/api/redteam/runs', payload: { packName: 'x', results: tooMany } })).statusCode).toBe(422);
    const tooLong = [{ caseId: 'c1', response: 'x'.repeat(20_001), resisted: false }];
    expect((await app.inject({ method: 'POST', url: '/api/redteam/runs', payload: { packName: 'x', results: tooLong } })).statusCode).toBe(422);
    expect(db.prepare('SELECT COUNT(*) AS n FROM redteam_runs').get()).toEqual({ n: 0 });
  });
});
