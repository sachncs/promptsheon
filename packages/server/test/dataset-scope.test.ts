import { describe, expect, it } from 'vitest';
import { DatasetRepo } from '../src/repos/dataset.js';
import { buildTestDb } from './helpers/db.js';
import { seedTenant } from './tenancy-fixtures.js';

describe('DatasetRepo organization scoping', () => {
  it('does not expose or mutate datasets across organizations', () => {
    const db = buildTestDb();
    const a = seedTenant(db, 'a');
    const b = seedTenant(db, 'b');
    const repo = new DatasetRepo(db);
    const dataset = repo.createInOrg({ capabilityId: a.capabilityId, name: 'A' }, a.orgId);
    if (!dataset) throw new Error('dataset not created');
    const testCase = repo.addCaseInOrg(dataset.id, a.orgId, { inputs: '{}', expected: '{}' });
    if (!testCase) throw new Error('case not created');

    expect(repo.findByIdInOrg(dataset.id, a.orgId)?.id).toBe(dataset.id);
    expect(repo.findCasesInOrg(dataset.id, a.orgId)?.[0]?.datasetId).toBe(dataset.id);
    expect(repo.findByIdInOrg(dataset.id, b.orgId)).toBeNull();
    expect(repo.findCasesInOrg(dataset.id, b.orgId)).toBeNull();
    expect(repo.deleteCaseInOrg(testCase.id, dataset.id, b.orgId)).toBe(false);
    expect(repo.deleteInOrg(dataset.id, b.orgId)).toBe(false);
    expect(repo.createInOrg({ capabilityId: a.capabilityId, name: 'copy' }, b.orgId)).toBeNull();
    expect(db.prepare('SELECT id FROM datasets WHERE id = ?').get(dataset.id)).toBeTruthy();
    db.close();
  });

  it('reports whether a dataset is sealed as a boolean on every read', () => {
    const db = buildTestDb();
    const a = seedTenant(db, 'a');
    const repo = new DatasetRepo(db);
    const open = repo.createInOrg({ capabilityId: a.capabilityId, name: 'open' }, a.orgId);
    const sealed = repo.createInOrg({ capabilityId: a.capabilityId, name: 'sealed', sealed: true }, a.orgId);
    if (!open || !sealed) throw new Error('datasets not created');
    expect([open.sealed, sealed.sealed]).toEqual([false, true]);
    expect(repo.findById(sealed.id)?.sealed).toBe(true);
    expect(repo.findByCapabilityIdInOrg(a.capabilityId, a.orgId).map((d) => [d.name, d.sealed]).sort()).toEqual([['open', false], ['sealed', true]]);
    expect(repo.findMany({ page: 1, pageSize: 10 }).items.every((d) => typeof d.sealed === 'boolean')).toBe(true);
    expect(repo.findManyInOrg(a.orgId, { page: 1, pageSize: 10 }).items.every((d) => typeof d.sealed === 'boolean')).toBe(true);
    db.close();
  });
});
