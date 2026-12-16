import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuditRoutes } from '../src/routes/audit.js';
import { AuditReplicationService } from '../src/application/audit-replication-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { AuditEntryLabeler } from '../src/application/audit-entry-labels.js';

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

describe('audit routes', () => {
  let db: ReturnType<typeof import('better-sqlite3')>;
  let app: FastifyInstance;
  let audit: AuditChain;

  beforeEach(async () => {
    db = (await import('better-sqlite3')).default(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'Org', 'org', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-test', 'org-1', 'test@example.com', 'Test', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    audit = new AuditChain(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = { userId: 'u-test', orgId: 'org-1', role: request.headers['x-test-role'] === 'viewer' ? 'viewer' : 'admin' };
      done();
    });
    await app.register(async (instance) => {
      registerAuditRoutes(instance, { auditChain: audit, replication: new AuditReplicationService(audit) });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('serves entry details to the organization\'s admins only, since they record what admin-only routes withhold', async () => {
    const details = JSON.stringify({ name: 'STRIPE_LIVE_KEY', fingerprint: 'fp-1' });
    audit.append({ userId: 'u-test', action: 'vault.secret_set', resource: 'vault_secret', details, resourceKind: 'vault_secret', resourceId: 's1', organizationId: 'org-1' });

    const asViewer = await app.inject({ method: 'GET', url: '/api/audit', headers: { 'x-test-role': 'viewer' } });
    const asAdmin = await app.inject({ method: 'GET', url: '/api/audit' });

    expect(asViewer.json().entries).toEqual([expect.objectContaining({ action: 'vault.secret_set', details: '' })]);
    expect(asViewer.body).not.toContain('STRIPE_LIVE_KEY');
    expect(asAdmin.json().entries).toEqual([expect.objectContaining({ details })]);
  });

  it('appends + lists entries, returns verify state', async () => {
    audit.append({ userId: 'u-test', action: 'test.action', resource: 'thing', details: '{}', resourceKind: 'thing', resourceId: '1' });
    audit.append({ userId: 'u-test', action: 'test.action2', resource: 'thing', details: '{}', resourceKind: 'thing', resourceId: '1' });

    const list = await app.inject({ method: 'GET', url: '/api/audit' });
    const listBody = list.json() as { entries: Array<{ action: string }> };
    expect(listBody.entries.length).toBe(2);

    const verify = await app.inject({ method: 'GET', url: '/api/audit/verify' });
    expect(verify.statusCode).toBe(200);
    const verifyBody = verify.json() as { valid: boolean };
    expect(verifyBody.valid).toBe(true);

    const state = await app.inject({ method: 'GET', url: '/api/audit/state' });
    const stateBody = state.json() as { lastHash: string; lastRowid: number };
    expect(stateBody.lastHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stateBody.lastRowid).toBeGreaterThan(0);
  });

  it('filters entries by action', async () => {
    audit.append({ userId: 'u-test', action: 'alpha', resource: 'r', details: '{}', resourceKind: 'r', resourceId: '1' });
    audit.append({ userId: 'u-test', action: 'beta', resource: 'r', details: '{}', resourceKind: 'r', resourceId: '1' });
    const res = await app.inject({ method: 'GET', url: '/api/audit?action=alpha' });
    const body = res.json() as { entries: Array<{ action: string }> };
    expect(body.entries.length).toBe(1);
    expect(body.entries[0]!.action).toBe('alpha');
  });

  it('filters entries by resource and resource id, so one release lists only its own lifecycle', async () => {
    audit.append({ userId: 'u-test', action: 'release.create', resource: 'release', details: '{}', resourceKind: 'release', resourceId: 'rel-1' });
    audit.append({ userId: 'u-test', action: 'release.create', resource: 'release', details: '{}', resourceKind: 'release', resourceId: 'rel-2' });
    audit.append({ userId: 'u-test', action: 'release.sign', resource: 'release', details: '{}', resourceKind: 'release', resourceId: 'rel-1' });
    audit.append({ userId: 'u-test', action: 'other', resource: 'thing', details: '{}', resourceKind: 'thing', resourceId: 'rel-1' });
    const res = await app.inject({ method: 'GET', url: '/api/audit?resource=release&resourceId=rel-1' });
    const body = res.json() as { entries: Array<{ action: string; resourceId: string }> };
    expect(body.entries.map((entry) => [entry.action, entry.resourceId])).toEqual([['release.sign', 'rel-1'], ['release.create', 'rel-1']]);
  });

  it('reads one page from SQL, newest first, however large the organization\'s log is', async () => {
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-2', 'Other', 'other', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    const seeded = 2_000;
    const ids: string[] = [];
    for (let i = 0; i < seeded; i += 1) {
      const action = i % 2 === 0 ? 'even' : 'odd';
      const entry = audit.append({ userId: 'u-test', action, resource: `r${i % 4}`, details: '{}', resourceKind: 'r', resourceId: String(i), organizationId: 'org-1' });
      if (action === 'even' && i % 4 === 0) ids.push(entry.id);
      audit.append({ userId: 'u-test', action, resource: `r${i % 4}`, details: '{}', resourceKind: 'r', resourceId: String(i), organizationId: 'org-2' });
    }
    // Every row any statement hands back to JavaScript while the request is served.
    const rowsRead: number[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      statement.all = (...params: unknown[]) => {
        const rows = all(...params);
        rowsRead.push(rows.length);
        return rows;
      };
      return statement;
    });

    const res = await app.inject({ method: 'GET', url: '/api/audit?action=even&resource=r0&limit=7&offset=20' });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { entries: Array<{ id: string }>; limit: number; offset: number };
    expect(body.limit).toBe(7);
    expect(body.offset).toBe(20);
    expect(body.entries.map((entry) => entry.id)).toEqual([...ids].reverse().slice(20, 27));
    expect(Math.max(0, ...rowsRead)).toBeLessThanOrEqual(7);
  });

  it('returns an empty page past the end of the log', async () => {
    audit.append({ userId: 'u-test', action: 'alpha', resource: 'r', details: '{}', resourceKind: 'r', resourceId: '1' });
    const res = await app.inject({ method: 'GET', url: '/api/audit?offset=5' });
    expect(res.json()).toEqual({ entries: [], limit: 100, offset: 5 });
  });
});

describe('audit routes with entry labels', () => {
  it("names each entry's actor and resource from the caller's organization, beside its ids", async () => {
    const db = (await import('better-sqlite3')).default(':memory:');
    applyMigrations(db, loadAllMigrations());
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'Org', 'org', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-test', 'org-1', 'test@example.com', 'Test', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    const audit = new AuditChain(db);
    const labelsAskedFor: string[] = [];
    const labeler = new AuditEntryLabeler({
      users: { findByIdInOrg: (id, organizationId) => { labelsAskedFor.push(organizationId); return id === 'u-test' ? { name: 'Test' } : null; } },
      releases: { findByIdInOrg: () => ({ capabilityId: 'cap-1', capabilityVersion: 3, environment: 'prod' }) },
      capabilities: { findByIdInOrg: () => ({ id: 'cap-1', name: 'City namer' }) },
    });
    const app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = { userId: 'u-test', orgId: 'org-1', role: 'viewer' };
      done();
    });
    registerAuditRoutes(app, { auditChain: audit, replication: new AuditReplicationService(audit), labeler });
    await app.ready();
    audit.append({ userId: 'u-test', action: 'release.active', resource: 'release', details: '{}', resourceKind: 'release', resourceId: 'rel-1', organizationId: 'org-1' });

    const response = await app.inject({ method: 'GET', url: '/api/audit' });

    expect(response.json().entries).toEqual([expect.objectContaining({
      resourceId: 'rel-1',
      actorName: 'Test',
      resourceLabel: 'City namer v3 · prod',
      capabilityId: 'cap-1',
    })]);
    expect(new Set(labelsAskedFor)).toEqual(new Set(['org-1']));
    await app.close();
    db.close();
  });
});
