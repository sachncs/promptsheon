import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { AuditChain } from '../src/audit/chain.js';
import { adminOnly } from '../src/middleware/admin.js';
import { registerRetentionRoutes } from '../src/routes/retention.js';
import { RetentionSweeper } from '../src/scheduler/retention-sweeper.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';
import { seedRelease, seedTenant, type SeededTenant } from './tenancy-fixtures.js';

/**
 * GET /api/orgs/:id/retention reads how long an organization keeps eval
 * results; POST /api/orgs/:id/retention/sweep deletes the ones past it now.
 * Both are for the organization's admins, and neither reaches another
 * organization.
 */

const DEFAULT_RETENTION_DAYS = 90;
const LONG_AGO = '2020-01-01T00:00:00.000Z';

let db: Database.Database;
let audit: AuditChain;
let a: SeededTenant;
let b: SeededTenant;
let caller: TestCaller;
let app: FastifyInstance;

/** Gives `org` one finished eval run, started long ago, with one scored result. */
function seedOldResult(org: SeededTenant): void {
  const release = seedRelease(db, org);
  db.prepare("INSERT INTO datasets (id, capability_id, name, description, created_at, updated_at) VALUES (?, ?, 'D', '', ?, ?)")
    .run(`dataset-${org.orgId}`, org.capabilityId, LONG_AGO, LONG_AGO);
  db.prepare("INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at) VALUES (?, ?, ?, 'test', 'passed', ?)")
    .run(`run-${org.orgId}`, release, `dataset-${org.orgId}`, LONG_AGO);
  db.prepare("INSERT INTO eval_results (id, run_id, seq, actual) VALUES (?, ?, 1, '{}')").run(`result-${org.orgId}`, `run-${org.orgId}`);
}

const resultsOf = (org: SeededTenant) =>
  (db.prepare('SELECT COUNT(*) AS count FROM eval_results WHERE run_id = ?').get(`run-${org.orgId}`) as { count: number }).count;

function sweepEntries(): Array<{ userId: string; organizationId: string; details: { organizationId: string; swept: Array<{ table: string; deletedRows: number }> } }> {
  const rows = db.prepare("SELECT user_id AS userId, organization_id AS organizationId, details FROM audit_entries WHERE action = 'org.retention.swept' ORDER BY rowid")
    .all() as Array<{ userId: string; organizationId: string; details: string }>;
  return rows.map((row) => ({ ...row, details: JSON.parse(row.details) as never }));
}

beforeEach(async () => {
  db = buildTestDb();
  audit = new AuditChain(db);
  a = seedTenant(db, 'retention-a');
  b = seedTenant(db, 'retention-b');
  caller = { orgId: a.orgId, role: 'admin', userId: a.userId };
  const sweeper = new RetentionSweeper(db, audit);
  app = await gatedRouteApp(() => caller, (instance) => registerRetentionRoutes(instance, { sweeper, auditChain: audit, adminOnly }));
});

afterEach(async () => {
  await app.close();
  db.close();
});

const as = (role: OrgRole) => { caller = { ...caller, role }; };
const read = (orgId: string) => app.inject({ method: 'GET', url: `/api/orgs/${orgId}/retention` });
const sweep = (orgId: string, query = '') => app.inject({ method: 'POST', url: `/api/orgs/${orgId}/retention/sweep${query}` });

describe('GET /api/orgs/:id/retention', () => {
  it('returns the default retention to an admin until one is set, then the one set', async () => {
    const response = await read(a.orgId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ organizationId: a.orgId, retentionDays: DEFAULT_RETENTION_DAYS });

    const put = await app.inject({ method: 'PUT', url: `/api/orgs/${a.orgId}/retention`, payload: { organizationId: a.orgId, days: 14 } });
    expect(put.statusCode).toBe(200);
    expect((await read(a.orgId)).json()).toEqual({ organizationId: a.orgId, retentionDays: 14 });
  });

  it("reads each organization's own retention", async () => {
    db.prepare("INSERT INTO system_config (key, value, updated_by) VALUES (?, '7', 'system')").run(`org.retention.days.${b.orgId}`);
    expect((await read(a.orgId)).json()).toEqual({ organizationId: a.orgId, retentionDays: DEFAULT_RETENTION_DAYS });
  });

  it('refuses every role below admin with 403 INSUFFICIENT_ROLE', async () => {
    for (const role of ['viewer', 'editor', 'approver'] as OrgRole[]) {
      as(role);
      const response = await read(a.orgId);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    }
  });

  it("hides another organization's retention behind 404", async () => {
    db.prepare("INSERT INTO system_config (key, value, updated_by) VALUES (?, '7', 'system')").run(`org.retention.days.${b.orgId}`);
    const response = await read(b.orgId);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
  });

  it('refuses an id that is only whitespace with 422 VALIDATION_ERROR', async () => {
    const response = await read('%20%20');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
  });
});

describe('POST /api/orgs/:id/retention/sweep', () => {
  beforeEach(() => {
    seedOldResult(a);
    seedOldResult(b);
  });

  it("deletes the organization's results past its retention, and no other organization's", async () => {
    const response = await sweep(a.orgId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ swept: [{ table: 'eval_results', deletedRows: 1, cutoff: expect.any(String) }] });
    expect(resultsOf(a)).toBe(0);
    expect(resultsOf(b)).toBe(1);
    // The run itself is kept, marked with when its results went.
    expect(db.prepare('SELECT results_purged_at AS purgedAt FROM eval_runs WHERE id = ?').get(`run-${a.orgId}`)).toEqual({ purgedAt: expect.any(String) });
  });

  it('audits the sweep under the organization, naming the admin who asked for it', async () => {
    await sweep(a.orgId);
    expect(sweepEntries()).toEqual([{
      userId: a.userId,
      organizationId: a.orgId,
      details: { organizationId: a.orgId, swept: [expect.objectContaining({ table: 'eval_results', deletedRows: 1 })] },
    }]);
    expect(audit.verify().valid).toBe(true);
  });

  it('answers an empty list and writes no entry when nothing is past retention', async () => {
    expect((await sweep(a.orgId)).statusCode).toBe(200);
    const again = await sweep(a.orgId);
    expect(again.json()).toEqual({ swept: [] });
    expect(sweepEntries()).toHaveLength(1);
  });

  it('refuses every role below admin with 403 INSUFFICIENT_ROLE and deletes nothing', async () => {
    for (const role of ['viewer', 'editor', 'approver'] as OrgRole[]) {
      as(role);
      const response = await sweep(a.orgId);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE' } });
    }
    expect(resultsOf(a)).toBe(1);
    expect(sweepEntries()).toEqual([]);
  });

  it("answers 404 for another organization and deletes none of its results", async () => {
    const response = await sweep(b.orgId);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    expect(resultsOf(b)).toBe(1);
    expect(sweepEntries()).toEqual([]);
  });

  it('refuses an empty retention class with 422 VALIDATION_ERROR and deletes nothing', async () => {
    const response = await sweep(a.orgId, '?retentionClass=');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    expect(resultsOf(a)).toBe(1);
  });
});
