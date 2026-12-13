import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { AuditChain } from '../src/audit/chain.js';
import { adminOnly } from '../src/middleware/admin.js';
import { OrgSettingsRepo } from '../src/repos/org-settings.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerOrgSettingsRoutes } from '../src/routes/org-settings.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

/**
 * GET /api/orgs/:id/settings: every member of an organization reads its data
 * residency and encryption settings; no one reads another organization's.
 */

let db: Database.Database;
let a: SeededTenant;
let b: SeededTenant;
let caller: TestCaller;
let app: FastifyInstance;

beforeEach(async () => {
  db = buildTestDb();
  a = seedTenant(db, 'settings-a');
  b = seedTenant(db, 'settings-b');
  db.prepare("UPDATE orgs SET residency = 'eu', kms_provider = 'local', encryption_at_rest = 1 WHERE id = ?").run(a.orgId);
  caller = { orgId: a.orgId, role: 'viewer', userId: a.userId };
  app = await gatedRouteApp(() => caller, (instance) => registerOrgSettingsRoutes(instance, {
    orgSettingsRepo: new OrgSettingsRepo(db),
    vaultRepo: new VaultRepo(db, new LocalKms(db)),
    adminOnly,
    auditChain: new AuditChain(db),
  }));
});

afterEach(async () => {
  await app.close();
  db.close();
});

const read = (orgId: string) => app.inject({ method: 'GET', url: `/api/orgs/${orgId}/settings` });

describe('GET /api/orgs/:id/settings', () => {
  it('returns the stored settings to every member role, a viewer included', async () => {
    for (const role of ['viewer', 'editor', 'approver', 'admin'] as OrgRole[]) {
      caller = { ...caller, role };
      const response = await read(a.orgId);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ orgId: a.orgId, residency: 'eu', encryptionAtRest: true, kmsProvider: 'local' });
    }
  });

  it('reflects a change to the stored settings', async () => {
    db.prepare("UPDATE orgs SET residency = 'ap' WHERE id = ?").run(a.orgId);
    expect((await read(a.orgId)).json()).toMatchObject({ residency: 'ap' });
  });

  it('writes no audit entry for a read', async () => {
    await read(a.orgId);
    expect(db.prepare('SELECT COUNT(*) AS count FROM audit_entries').get()).toEqual({ count: 0 });
  });

  it("hides another organization's settings behind 404, even from an admin", async () => {
    caller = { ...caller, role: 'admin' };
    const response = await read(b.orgId);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
  });

  it('answers 404 NOT_FOUND when the caller organization has no record', async () => {
    caller = { orgId: 'org-without-record', role: 'admin', userId: 'user-x' };
    const response = await read('org-without-record');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'org not found' } });
  });

  it('refuses an id that is only whitespace with 422 VALIDATION_ERROR', async () => {
    const response = await read('%20%20');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
  });
});
