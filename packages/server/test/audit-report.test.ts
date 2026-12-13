import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { AUDIT_REPORT_PAGE_MAX, AuditChain } from '../src/audit/chain.js';
import { registerAuditReportRoutes } from '../src/routes/audit-report.js';
import { testOrgContext } from './helpers/org-context.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  return db;
}

function buildApp(): { app: FastifyInstance; db: Database.Database } {
  const db = openDb();
  db.prepare(
    `INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org-1','O','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  ).run();
  db.prepare(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u-alice','alice@e.test','Alice','admin',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  ).run();
  db.prepare(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u-bob','bob@e.test','Bob','admin',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  ).run();
  db.prepare(`UPDATE users SET org_id = 'org-1' WHERE id IN ('u-alice', 'u-bob')`).run();
  const audit = new AuditChain(db);
  audit.append({
    userId: 'u-alice',
    action: 'workspace.create',
    resource: 'workspace',
    details: '{"id":"w-1"}',
    resourceKind: 'workspace',
    resourceId: 'w-1',
  });
  audit.append({
    userId: 'u-bob',
    action: 'release.activate',
    resource: 'release',
    details: '{"id":"r-1"}',
    resourceKind: 'release',
    resourceId: 'r-1',
  });
  const app = Fastify({ logger: false });
  app.addHook('preHandler', (request, _reply, done) => {
    request.userId = 'u-test';
    request.orgContext = testOrgContext('org-1', request.headers['x-test-role'] === 'admin' ? 'admin' : 'viewer');
    done();
  });
  registerAuditReportRoutes(app, { auditChain: audit });
  return { app, db };
}

describe('GET /api/audit/report', () => {
  it('returns a signed JSON report with the chain head + entry rows', async () => {
    const { app } = buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/api/audit/report',
      headers: { 'x-user-id': 'u-test', 'x-org-id': 'org-1' },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json() as {
      organizationId: string;
      entryCount: number;
      chainValid: boolean;
      chainHead: string;
      entries: Array<{ actor: string; action: string }>;
      signature: { algorithm: string; value: string };
    };
    expect(body.organizationId).toBe('org-1');
    expect(body.entryCount).toBe(2);
    expect(body.chainValid).toBe(true);
    expect(body.chainHead).toMatch(/^[0-9a-f]{64}$/);
    expect(body.entries.map((e) => e.actor)).toEqual(['u-alice', 'u-bob']);
    expect(body.signature.algorithm).toBe('sha256-content-v1');
    expect(body.signature.value).toMatch(/^[0-9a-f]{64}$/);
    const { signature, ...unsigned } = body as typeof body & { signature: { algorithm: string; value: string } };
    expect(signature.value).toBe(createHash('sha256').update(JSON.stringify(unsigned)).digest('hex'));
  });

  it('gives entry details to admins only, as GET /api/audit does', async () => {
    const { app } = buildApp();
    const asViewer = await app.inject({ method: 'GET', url: '/api/audit/report' });
    const asAdmin = await app.inject({ method: 'GET', url: '/api/audit/report', headers: { 'x-test-role': 'admin' } });
    expect(asViewer.json<{ entries: Array<{ details: string }> }>().entries.map((entry) => entry.details)).toEqual(['', '']);
    expect(asAdmin.json<{ entries: Array<{ details: string }> }>().entries.map((entry) => entry.details)).toContain('{"id":"r-1"}');
  });

  it('excludes audit entries from another organization', async () => {
    const { app, db } = buildApp();
    db.prepare(`INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org-2','O2','o2',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
    db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-other','org-2','other@e.test','Other','admin',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
    const audit = new AuditChain(db);
    audit.append({
      userId: 'u-other',
      action: 'secret.read',
      resource: 'vault',
      details: '{}',
      resourceKind: 'vault',
      resourceId: 'other-secret',
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/audit/report',
      headers: { 'x-user-id': 'u-test', 'x-org-id': 'org-1' },
    });
    const body = response.json() as { entries: Array<{ actor: string }> };
    expect(response.statusCode).toBe(200);
    expect(body.entries).toHaveLength(2);
    expect(body.entries.some((entry) => entry.actor === 'u-other')).toBe(false);
    await app.close();
  });

  it('rejects requests without an org context', async () => {
    const db = openDb();
    const audit = new AuditChain(db);
    const app = Fastify({ logger: false });
    registerAuditReportRoutes(app, { auditChain: audit });
    const r = await app.inject({
      method: 'GET',
      url: '/api/audit/report',
      headers: { 'x-user-id': 'u-test' },
    });
    expect(r.statusCode).toBe(401);
  });

  it('filters by actor', async () => {
    const { app } = buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/api/audit/report?actor=u-alice',
      headers: { 'x-user-id': 'u-test', 'x-org-id': 'org-1' },
    });
    const body = r.json() as { entries: unknown[]; entryCount: number };
    expect(body.entryCount).toBe(1);
  });

  it('flags broken chain correctly when an entry was tampered', async () => {
    // Build a DB, drop the append-only trigger, then append one
    // entry via AuditChain. This simulates a tampering scenario.
    const db = openDb();
    db.exec('DROP TRIGGER IF EXISTS audit_entries_no_update');
    db.prepare(
      `INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org-1','O','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run();
    const audit = new AuditChain(db);
    audit.append({
      userId: 'u',
      action: 'a',
      resource: 'r',
      details: '{}',
      resourceKind: 'r',
      resourceId: '1',
    });
    // Tamper: bypass the now-dropped trigger and update directly.
    db.prepare(
      `UPDATE audit_entries SET details = '{"tampered":true}' WHERE id IN (SELECT id FROM audit_entries LIMIT 1)`,
    ).run();
    const app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1');
      done();
    });
    registerAuditReportRoutes(app, { auditChain: audit });
    const r = await app.inject({
      method: 'GET',
      url: '/api/audit/report',
      headers: { 'x-org-id': 'org-1' },
    });
    const body = r.json() as { chainValid: boolean };
    expect(body.chainValid).toBe(false);
  });

  it('sends Content-Disposition attachment header', async () => {
    const { app } = buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/api/audit/report',
      headers: { 'x-user-id': 'u-test', 'x-org-id': 'org-1' },
    });
    const cd = r.headers['content-disposition'];
    expect(cd).toMatch(/^attachment; filename=/);
  });

  it('without a cursor returns the first page and says it is the last one, as before paging', async () => {
    const { app } = buildApp();
    const r = await app.inject({ method: 'GET', url: '/api/audit/report' });
    const body = r.json() as { cursor: string | null; nextCursor: string | null; filters: Record<string, unknown> };
    expect(body.cursor).toBeNull();
    expect(body.nextCursor).toBeNull();
    expect(body.filters).toEqual({ limit: AUDIT_REPORT_PAGE_MAX });
  });

  it('pages a range larger than one page in chain order, without repeating or skipping an entry', async () => {
    const { app, db } = buildApp();
    const audit = new AuditChain(db);
    for (let index = 0; index < 5; index += 1) {
      audit.append({ userId: 'u-alice', action: 'manifest.save', resource: 'manifest', details: `{"index":${index}}`, resourceKind: 'manifest', resourceId: `m-${index}` });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await app.inject({ method: 'GET', url: `/api/audit/report?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}` });
      expect(r.statusCode).toBe(200);
      const body = r.json() as { cursor: string | null; nextCursor: string | null; entryCount: number; entries: Array<{ id: string }> };
      expect(body.cursor).toBe(cursor);
      expect(body.entryCount).toBe(body.entries.length);
      seen.push(...body.entries.map((entry) => entry.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(audit.entriesForOrganization('org-1').map((entry) => entry.id));
  });

  it('caps a page at the page maximum and hands the rest to the next page', async () => {
    const { app, db } = buildApp();
    const audit = new AuditChain(db);
    for (let index = 0; index < AUDIT_REPORT_PAGE_MAX; index += 1) {
      audit.append({ userId: 'u-bob', action: 'manifest.save', resource: 'manifest', details: '{}', resourceKind: 'manifest', resourceId: `m-${index}` });
    }
    // An old caller's larger limit is still accepted, but one page holds at most the maximum.
    const first = await app.inject({ method: 'GET', url: '/api/audit/report?limit=5000' });
    expect(first.statusCode).toBe(200);
    const page = first.json() as { entryCount: number; nextCursor: string | null; filters: { limit: number } };
    expect(page.entryCount).toBe(AUDIT_REPORT_PAGE_MAX);
    expect(page.filters.limit).toBe(AUDIT_REPORT_PAGE_MAX);
    expect(page.nextCursor).not.toBeNull();
    const second = await app.inject({ method: 'GET', url: `/api/audit/report?cursor=${encodeURIComponent(String(page.nextCursor))}` });
    expect(second.json()).toMatchObject({ entryCount: 2, nextCursor: null });
  });

  it('applies the time range in the query', async () => {
    const { app } = buildApp();
    const countFor = async (query: string): Promise<number> => {
      const r = await app.inject({ method: 'GET', url: `/api/audit/report?${query}` });
      return (r.json() as { entryCount: number }).entryCount;
    };
    expect(await countFor(`fromTime=1970-01-01T00:00:00.000Z&toTime=9999-01-01T00:00:00.000Z`)).toBe(2);
    expect(await countFor(`fromTime=9999-01-01T00:00:00.000Z`)).toBe(0);
    expect(await countFor(`toTime=1970-01-01T00:00:00.000Z`)).toBe(0);
  });

  it('refuses a cursor it did not issue', async () => {
    const { app } = buildApp();
    for (const cursor of ['not-a-cursor', Buffer.from('["2026-01-01T00:00:00.000Z","ev-1"]').toString('base64url'), Buffer.from('["audit",0]').toString('base64url')]) {
      const r = await app.inject({ method: 'GET', url: `/api/audit/report?cursor=${encodeURIComponent(cursor)}` });
      expect(r.statusCode).toBe(422);
      expect((r.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });
});
