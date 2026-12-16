import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory, type DatasetCase, type OrgRole } from '@promptsheon/shared';
import { fileURLToPath } from 'node:url';
import { AuditChain } from '../src/audit/chain.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { registerDatasetRoutes } from '../src/routes/dataset.js';
import { seedCapability } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));

interface AuditRow {
  action: string;
  details: string;
  resource_kind: string;
  resource_id: string;
  organization_id: string | null;
}

describe('PUT /api/datasets/:datasetId/cases/:caseId', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let repo: DatasetRepo;
  let openId: string;
  let sealedId: string;
  let foreignId: string;
  let openCase: DatasetCase;
  let sealedCase: DatasetCase;
  let foreignCase: DatasetCase;

  const build = async (role: OrgRole) => {
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1', role);
      done();
    });
    registerDatasetRoutes(app, repo, new AuditChain(db));
    await app.ready();
  };
  const edit = (datasetId: string, caseId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/datasets/${datasetId}/cases/${caseId}`, payload });
  const auditRows = () => db.prepare(
    "SELECT action, details, resource_kind, resource_id, organization_id FROM audit_entries WHERE action = 'dataset.case.updated'",
  ).all() as AuditRow[];

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    repo = new DatasetRepo(db);
    openId = seedCapability(db, 'org-1', 'cap-1').datasetId;
    foreignId = seedCapability(db, 'org-2', 'cap-2').datasetId;
    sealedId = repo.createInOrg({ capabilityId: 'cap-1', name: 'Held out', sealed: true }, 'org-1')!.id;
    repo.addCaseInOrg(openId, 'org-1', { inputs: '{"q":"first"}', expected: 'one', description: '' });
    openCase = repo.addCaseInOrg(openId, 'org-1', { inputs: '{"q":"capital?"}', expected: 'Lyon', description: 'wrong answer' })!;
    sealedCase = repo.addCaseInOrg(sealedId, 'org-1', { inputs: '{"q":"secret"}', expected: '"a"', description: '' })!;
    foreignCase = repo.addCaseInOrg(foreignId, 'org-2', { inputs: '{"q":"theirs"}', expected: '"b"', description: '' })!;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('replaces the case in place, answers with it and records which fields changed', async () => {
    await build('editor');
    const edited = await edit(openId, openCase.id, { inputs: '{"q":"capital of France?"}', expected: 'Paris', description: 'wrong answer' });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toEqual({ ...openCase, inputs: '{"q":"capital of France?"}', expected: 'Paris', description: 'wrong answer' });
    expect(repo.findCasesInOrg(openId, 'org-1')!.map((item) => [item.seq, item.expected])).toEqual([[1, 'one'], [2, 'Paris']]);
    expect(auditRows()).toEqual([{
      action: 'dataset.case.updated',
      details: JSON.stringify({ caseId: openCase.id, changed: ['inputs', 'expected'] }),
      resource_kind: 'dataset',
      resource_id: openId,
      organization_id: 'org-1',
    }]);
  });

  it('records nothing when the edit changes nothing', async () => {
    await build('editor');
    const same = await edit(openId, openCase.id, { inputs: openCase.inputs, expected: openCase.expected, description: openCase.description });
    expect(same.statusCode).toBe(200);
    expect(auditRows()).toEqual([]);
  });

  it('validates the body as adding a case does, and changes nothing it refuses', async () => {
    await build('editor');
    for (const payload of [{ inputs: 'not json', expected: 'Paris' }, { inputs: '["a"]', expected: 'Paris' }, { inputs: '{"q":"x"}', expected: '' }, { inputs: '{"q":"x"}' }]) {
      const refused = await edit(openId, openCase.id, payload);
      expect(refused.statusCode).toBe(422);
    }
    expect(repo.findCasesInOrg(openId, 'org-1')!.find((item) => item.id === openCase.id)).toEqual(openCase);
    expect(auditRows()).toEqual([]);
  });

  it.each(['editor', 'approver'] as const)('refuses a %s a sealed dataset\'s case', async (role) => {
    await build(role);
    const refused = await edit(sealedId, sealedCase.id, { inputs: '{"q":"planted"}', expected: '"x"' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: { code: 'DATASET_SEALED', message: 'only admins may change a sealed dataset' } });
    expect(repo.findCasesInOrg(sealedId, 'org-1')).toEqual([sealedCase]);
    expect(auditRows()).toEqual([]);
  });

  it('lets an admin edit a sealed dataset\'s case', async () => {
    await build('admin');
    const edited = await edit(sealedId, sealedCase.id, { inputs: '{"q":"secret v2"}', expected: '"a"' });
    expect(edited.statusCode).toBe(200);
    expect(repo.findCasesInOrg(sealedId, 'org-1')!.map((item) => item.inputs)).toEqual(['{"q":"secret v2"}']);
    expect(auditRows()).toHaveLength(1);
  });

  it('answers 404 for another organization\'s case, a case of another dataset and an unknown case', async () => {
    await build('admin');
    const payload = { inputs: '{"q":"hijack"}', expected: '"x"' };
    for (const [datasetId, caseId] of [[foreignId, foreignCase.id], [openId, foreignCase.id], [openId, sealedCase.id], [openId, 'no-such-case']] as const) {
      const missing = await edit(datasetId, caseId, payload);
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'dataset case not found' } });
    }
    expect(repo.findCasesInOrg(foreignId, 'org-2')).toEqual([foreignCase]);
    expect(repo.findCasesInOrg(sealedId, 'org-1')).toEqual([sealedCase]);
    expect(auditRows()).toEqual([]);
  });
});
