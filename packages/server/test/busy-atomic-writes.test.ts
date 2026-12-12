import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { databaseBusyRetryDelayMs } from '@promptsheon/shared/http-retry';
import { buildTestDb } from './helpers/db.js';
import { AuditChain } from '../src/audit/chain.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { registerApiKeyRoutes } from '../src/routes/api-keys.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { rowChangeCounter } from '../src/db/busy.js';
import { SpendAdmissionScopes } from '../src/hardening/spend-admissions.js';

const ORG = 'org-atomic';
const ADMIN = 'u-atomic-admin';
const TARGET = 'u-atomic-target';

/**
 * Makes the next run of a statement whose SQL contains `fragment` fail as
 * SQLite does when another connection holds the write lock past the busy
 * timeout. A real lock cannot fall between a change and its audit entry once
 * they share a transaction, so the refusal is raised where the lock would
 * be met: at that statement.
 */
function lockStatementOnce(db: Database.Database, fragment: string): void {
  const prepare = db.prepare.bind(db);
  let armed = true;
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!armed || !sql.includes(fragment)) return statement;
    armed = false;
    return new Proxy(statement, {
      get(target, property, receiver) {
        if (property === 'run') return () => { throw new Database.SqliteError('database is locked', 'SQLITE_BUSY'); };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
}

function auditActions(db: Database.Database, action: string): number {
  return (db.prepare('SELECT count(*) AS count FROM audit_entries WHERE action = ?').get(action) as { count: number }).count;
}

function seedOrg(db: Database.Database): void {
  db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Atomic', 'atomic', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(ORG);
  const user = db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
  user.run(ADMIN, ORG, 'admin@atomic.test', 'Admin');
  user.run(TARGET, ORG, 'target@atomic.test', 'Target');
  const member = db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'admin', CURRENT_TIMESTAMP)");
  member.run(ORG, ADMIN);
  member.run(ORG, TARGET);
}

describe('API key writes under a lock on the audit write', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let keys: ApiKeyRepo;
  let audit: AuditChain;

  beforeEach(async () => {
    db = buildTestDb();
    seedOrg(db);
    keys = new ApiKeyRepo(db);
    audit = new AuditChain(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = ADMIN;
      request.orgContext = { userId: ADMIN, orgId: ORG, role: 'admin' };
      done();
    });
    registerApiKeyRoutes(app, { apiKeyRepo: keys, auditChain: audit });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    db.close();
  });

  const revoked = (id: string): boolean =>
    (db.prepare('SELECT revoked FROM api_keys WHERE id = ?').get(id) as { revoked: number }).revoked === 1;

  it('revokes nothing when the audit write is refused, and the retry revokes the key and audits it once', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'k', userId: TARGET } });
    const { id } = created.json() as { id: string };

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    const refused = await app.inject({ method: 'DELETE', url: `/api/api-keys/${id}` });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY' } });
    // The caller was told the request failed, and it did: the key still works and no entry claims otherwise.
    expect(revoked(id)).toBe(false);
    expect(auditActions(db, 'api-key.revoke')).toBe(0);

    // Every client sends a refused DELETE again; that retry finds the key and revokes it.
    const refusal = { method: 'DELETE', status: refused.statusCode, body: refused.json(), retryAfter: refused.headers['retry-after'] as string };
    expect(databaseBusyRetryDelayMs(refusal, 0, 0)).toBe(1_000);
    const retried = await app.inject({ method: 'DELETE', url: `/api/api-keys/${id}` });
    expect(retried.statusCode).toBe(204);
    expect(revoked(id)).toBe(true);
    expect(auditActions(db, 'api-key.revoke')).toBe(1);
    expect(audit.verify().valid).toBe(true);
  });

  it('keeps no unaudited key when the audit write of a new key is refused', async () => {
    lockStatementOnce(db, 'INSERT INTO audit_entries');
    const refused = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'k', userId: TARGET } });
    expect(refused.statusCode).toBe(503);
    // The caller never saw the key, so none may exist.
    expect(db.prepare('SELECT count(*) AS count FROM api_keys').get()).toEqual({ count: 0 });
    expect(auditActions(db, 'api-key.create')).toBe(0);
  });
});

describe('AuditChain', () => {
  let db: Database.Database;
  let audit: AuditChain;

  beforeEach(() => {
    db = buildTestDb();
    seedOrg(db);
    audit = new AuditChain(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  const entry = (action: string) => ({ userId: ADMIN, action, resource: 'test', details: '{}', resourceKind: 'test', resourceId: action });

  it('keeps an entry and the chain head that points at it together, so the chain still verifies after a refused append', () => {
    audit.append(entry('first'));
    lockStatementOnce(db, 'INSERT INTO audit_chain_state');
    expect(() => audit.append(entry('refused'))).toThrow('database is locked');
    expect(auditActions(db, 'refused')).toBe(0);
    audit.append(entry('second'));
    expect(audit.verify().valid).toBe(true);
  });

  it('commits a change without an entry when there is nothing to record', () => {
    const changed = audit.recordChange(() => {
      db.prepare("UPDATE users SET name = 'Renamed' WHERE id = ?").run(TARGET);
      return false;
    }, () => null);
    expect(changed).toBe(false);
    expect(db.prepare('SELECT name FROM users WHERE id = ?').get(TARGET)).toEqual({ name: 'Renamed' });
    expect(db.prepare('SELECT count(*) AS count FROM audit_entries').get()).toEqual({ count: 0 });
  });
});

describe('autonomy settings under a lock on the audit write', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = buildTestDb();
    seedOrg(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('changes no setting and records no decision when the audit write is refused', () => {
    const store = new DecisionStore(db);
    const governor = new AutonomyGovernor({ store, audit: new AuditChain(db), atomically: (work) => db.transaction(work).immediate() });
    lockStatementOnce(db, 'INSERT INTO audit_entries');
    expect(() => governor.configure(ORG, ADMIN, { level: 'auto-promote', maxActionsPerDay: 5, maxSpendUsdPerDay: 1 })).toThrow('database is locked');
    expect(governor.settings(ORG).level).toBe('observe');
    expect(db.prepare('SELECT count(*) AS count FROM decision_records').get()).toEqual({ count: 0 });

    // The PUT is sent again and lands whole: one setting, one decision, one entry.
    governor.configure(ORG, ADMIN, { level: 'auto-promote', maxActionsPerDay: 5, maxSpendUsdPerDay: 1 });
    expect(governor.settings(ORG).level).toBe('auto-promote');
    expect(db.prepare('SELECT count(*) AS count FROM decision_records').get()).toEqual({ count: 1 });
    expect(auditActions(db, 'autonomy.configured')).toBe(1);
  });
});
