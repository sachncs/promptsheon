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
import { IncomingWebhookService } from '../src/application/incoming-webhook-service.js';
import { ManifestApprovalService } from '../src/application/manifest-approval-service.js';
import { ReleaseService } from '../src/application/release-service.js';
import { IncomingWebhookRepo } from '../src/repos/incoming-webhook.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { OutgoingWebhookRepo } from '../src/repos/outgoing-webhook.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { UserRepo } from '../src/repos/user.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { registerIncomingWebhookRoutes } from '../src/routes/webhooks-incoming.js';
import { registerUserRoutes } from '../src/routes/users.js';
import { registerWebhookCrudRoutes } from '../src/routes/webhooks-crud.js';
import { registerBootstrapRoutes } from '../src/routes/bootstrap.js';
import { LlmSettingsService } from '../src/application/llm-settings-service.js';
import { LlmRouter } from '../src/llm/router.js';
import { OrgRepo } from '../src/repos/org.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { seedRelease, seedTenant } from './tenancy-fixtures.js';

const ORG = '00000000-0000-4000-8000-0000000a7031';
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

  it('records no outcome on a decision when the audit write of its settlement is refused', () => {
    const store = new DecisionStore(db);
    const governor = new AutonomyGovernor({ store, audit: new AuditChain(db), atomically: (work) => db.transaction(work).immediate() });
    const decision = governor.recordPerson(ORG, ADMIN, { action: 'schedule.ran', subjectKind: 'organization', subjectId: ORG, reason: 'scheduled', evidence: {} });
    const settle = () => governor.settle(ORG, decision.id, { succeeded: true, costUsd: 0.25, outcome: { status: 'completed' } });

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    expect(settle).toThrow('database is locked');
    expect(store.find(ORG, decision.id)?.costUsd ?? 0).toBe(0);

    settle();
    expect(store.find(ORG, decision.id)?.costUsd).toBe(0.25);
    expect(auditActions(db, 'decision.completed')).toBe(1);
  });
});

const WORKSPACE = '11111111-1111-4111-8111-0000000a7031';
const AGENT = 'a'.repeat(64);

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
}

/** An app whose requests come from ORG's admin, with the 503 DATABASE_BUSY refusal of production. */
async function adminApp(db: Database.Database, register: (app: FastifyInstance) => void | Promise<void>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
  app.addHook('preHandler', (request, _reply, done) => {
    request.userId = ADMIN;
    request.orgContext = { userId: ADMIN, orgId: ORG, role: 'admin' };
    done();
  });
  await register(app);
  await app.ready();
  return app;
}

describe('POST handlers under a lock on the audit write', () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  let audit: AuditChain;

  beforeEach(() => {
    db = buildTestDb();
    seedOrg(db);
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'ws', '', ?, '2026-01-01', '2026-01-01')").run(WORKSPACE, ORG);
    audit = new AuditChain(db);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
    db.close();
  });

  it('creates no outgoing webhook when its audit write is refused, and the retry creates one audited webhook', async () => {
    app = await adminApp(db, (instance) => { registerWebhookCrudRoutes(instance, { auditChain: audit, repo: new OutgoingWebhookRepo(db) }); });
    const create = () => app!.inject({ method: 'POST', url: '/api/webhooks', payload: { organizationId: ORG, label: 'ci', url: 'https://hooks.example.com/ci', events: ['run.completed'] } });

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    const refused = await create();
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY' } });
    expect(count(db, 'outgoing_webhooks')).toBe(0);
    expect(auditActions(db, 'webhook.create')).toBe(0);

    expect((await create()).statusCode).toBe(201);
    expect(count(db, 'outgoing_webhooks')).toBe(1);
    expect(auditActions(db, 'webhook.create')).toBe(1);
  });

  describe('incoming webhooks', () => {
    let vault: VaultRepo;

    beforeEach(async () => {
      vault = new VaultRepo(db, new LocalKms(db));
      const service = new IncomingWebhookService({
        repo: new IncomingWebhookRepo(db),
        vault,
        workspaces: new WorkspaceRepo(db),
        agents: { get: async () => ({}) },
        executions: { enqueue: () => { throw new Error('no deliveries in this test'); } },
      });
      app = await adminApp(db, (instance) => registerIncomingWebhookRoutes(instance, { service, auditChain: audit }));
    });

    const create = () => app!.inject({ method: 'POST', url: '/api/incoming-webhooks', payload: { workspaceId: WORKSPACE, label: 'Deploys', agentHash: AGENT, events: ['push'] } });

    it('keeps neither the webhook nor its secret when the audit write of a new one is refused', async () => {
      lockStatementOnce(db, 'INSERT INTO audit_entries');
      const refused = await create();
      expect(refused.statusCode).toBe(503);
      // The caller never saw the secret, so no webhook may accept deliveries signed with it.
      expect(count(db, 'incoming_webhooks')).toBe(0);
      expect(count(db, 'vault_secrets')).toBe(0);
      expect(auditActions(db, 'incoming_webhook.create')).toBe(0);

      expect((await create()).statusCode).toBe(201);
      expect(count(db, 'incoming_webhooks')).toBe(1);
      expect(count(db, 'vault_secrets')).toBe(1);
      expect(auditActions(db, 'incoming_webhook.create')).toBe(1);
    });

    it('keeps the old signing secret when the audit write of a rotation is refused', async () => {
      const created = (await create()).json<{ webhook: { id: string }; secret: string }>();
      const secretName = `incoming-webhook/${created.webhook.id}`;

      lockStatementOnce(db, 'INSERT INTO audit_entries');
      const refused = await app!.inject({ method: 'POST', url: `/api/incoming-webhooks/${created.webhook.id}/rotate-secret` });
      expect(refused.statusCode).toBe(503);
      // The caller was not given a new secret, so the sender's old one must still verify.
      expect(vault.resolve(ORG, secretName)).toBe(created.secret);
      expect(auditActions(db, 'incoming_webhook.rotate_secret')).toBe(0);

      const retried = await app!.inject({ method: 'POST', url: `/api/incoming-webhooks/${created.webhook.id}/rotate-secret` });
      expect(retried.statusCode).toBe(200);
      expect(vault.resolve(ORG, secretName)).toBe(retried.json<{ secret: string }>().secret);
      expect(auditActions(db, 'incoming_webhook.rotate_secret')).toBe(1);
    });
  });

  it('creates no user or membership when the audit write of a new user is refused', async () => {
    app = await adminApp(db, (instance) => registerUserRoutes(instance, { userRepo: new UserRepo(db), auditChain: audit, membershipRepo: new MembershipRepo(db) }));
    const create = () => app!.inject({ method: 'POST', url: '/api/users', payload: { email: 'new@atomic.test', name: 'New', role: 'editor' } });
    const created = (): number => (db.prepare("SELECT count(*) AS count FROM users WHERE email = 'new@atomic.test'").get() as { count: number }).count;

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    expect((await create()).statusCode).toBe(503);
    expect(created()).toBe(0);
    expect(count(db, 'org_members')).toBe(2);

    expect((await create()).statusCode).toBe(201);
    expect(created()).toBe(1);
    expect(count(db, 'org_members')).toBe(3);
    expect(auditActions(db, 'user.create')).toBe(1);
  });
});

describe('application writes under a lock on the audit write', () => {
  let db: Database.Database;
  let audit: AuditChain;

  beforeEach(() => {
    db = buildTestDb();
    audit = new AuditChain(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('moves no release and records no history when the audit write of a transition is refused', () => {
    const tenant = seedTenant(db, 'release');
    const releaseId = seedRelease(db, tenant);
    const releases = new ReleaseRepo(db);
    const service = new ReleaseService(releases, new ManifestRepo(db), audit);
    const rollBack = () => service.transition({ releaseId, organizationId: tenant.orgId, actorId: tenant.userId, to: 'rolled_back' });
    const history = (): number => (db.prepare('SELECT count(*) AS count FROM release_transitions WHERE release_id = ?').get(releaseId) as { count: number }).count;

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    expect(rollBack).toThrow('database is locked');
    expect(releases.findByIdInOrg(releaseId, tenant.orgId)?.status).toBe('active');
    expect(history()).toBe(0);

    // The retry finds the release still active and rolls it back once.
    expect(rollBack().status).toBe('rolled_back');
    expect(history()).toBe(1);
    expect(auditActions(db, 'release.rolled_back')).toBe(1);
  });

  it('counts no approval when the audit write of a vote is refused', () => {
    const tenant = seedTenant(db, 'vote');
    const manifests = new ManifestRepo(db);
    const hash = storeManifest(manifests, buildLeafManifest({ metadata: { capabilityId: tenant.capabilityId } }), tenant.orgId, { goal: 'g', createdBy: 'alice' });
    const service = new ManifestApprovalService(manifests, audit);

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    expect(() => service.vote(hash, tenant.orgId, tenant.userId, 'approve', 'lgtm')).toThrow('database is locked');
    expect(manifests.findApprovals(hash, tenant.orgId)).toEqual([]);

    expect(service.vote(hash, tenant.orgId, tenant.userId, 'approve', 'lgtm')?.distinctApprovers).toBe(1);
    expect(auditActions(db, 'manifest.approve')).toBe(1);
  });
});

describe('first-run admin bootstrap under a lock on the audit write', () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    db = buildTestDb();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
    db.close();
  });

  it('creates no organization, admin or session key when the audit write is refused, so the retry can still onboard', async () => {
    const users = new UserRepo(db);
    const memberships = new MembershipRepo(db);
    const vault = new VaultRepo(db, new LocalKms(db));
    app = Fastify({ logger: false });
    registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
    registerBootstrapRoutes(app, {
      userRepo: users,
      orgRepo: new OrgRepo(db),
      membershipRepo: memberships,
      llmRouter: new LlmRouter(),
      outboundPolicy: {},
      apiKeyRepo: new ApiKeyRepo(db),
      llmSettings: new LlmSettingsService(new SettingsResolver({}, {}, new SystemConfigRepo(db)), vault, users, memberships),
      auditChain: new AuditChain(db),
    });
    await app.ready();
    const bootstrap = () => app!.inject({ method: 'POST', url: '/api/bootstrap/admin', payload: { adminName: 'Admin', adminEmail: 'admin@first.test', orgName: 'First', orgSlug: 'first' } });

    // Migrations seed rows of their own, so the test counts what the request adds.
    const rows = () => [count(db, 'orgs'), count(db, 'users'), count(db, 'api_keys')];
    const [orgs = 0, people = 0, keys = 0] = rows();

    lockStatementOnce(db, 'INSERT INTO audit_entries');
    const refused = await bootstrap();
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['set-cookie']).toBeUndefined();
    // A half-made install would leave an admin nobody holds a key for, and the retry would be refused as ADMIN_EXISTS.
    expect(rows()).toEqual([orgs, people, keys]);
    expect(auditActions(db, 'bootstrap.admin.created')).toBe(0);

    expect((await bootstrap()).statusCode).toBe(201);
    expect(rows()).toEqual([orgs + 1, people + 1, keys + 1]);
    expect(auditActions(db, 'bootstrap.admin.created')).toBe(1);
    expect((await bootstrap()).statusCode).toBe(409);
  });
});
