import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildTestDb } from './helpers/db.js';
import { auditActions, lockStatementOnce } from './helpers/db-lock.js';
import { testOrgContext } from './helpers/org-context.js';
import { AuditChain } from '../src/audit/chain.js';
import { OrgSettingsRepo } from '../src/repos/org-settings.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerOrgSettingsRoutes } from '../src/routes/org-settings.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { rowChangeCounter } from '../src/db/busy.js';
import { SpendAdmissionScopes } from '../src/hardening/spend-admissions.js';

const ORG = 'org-settings-audit';

describe('PATCH /api/orgs/:id/settings', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let audit: AuditChain;
  let repo: OrgSettingsRepo;

  beforeEach(async () => {
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Settings', 'settings', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(ORG);
    db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-settings', ?, 's@x.test', 'S', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(ORG);
    audit = new AuditChain(db);
    repo = new OrgSettingsRepo(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
    app.addHook('preHandler', async (request) => {
      request.userId = 'u-settings';
      request.orgContext = testOrgContext(ORG, 'admin', 'u-settings');
    });
    registerOrgSettingsRoutes(app, {
      orgSettingsRepo: repo,
      vaultRepo: new VaultRepo(db, new LocalKms(db)),
      adminOnly: (request) => request.orgContext?.role === 'admin',
      auditChain: audit,
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    db.close();
  });

  const patch = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/api/orgs/${ORG}/settings`, payload });
  const entries = () => db.prepare("SELECT user_id AS userId, details, organization_id AS organizationId FROM audit_entries WHERE action = 'org.settings_update' ORDER BY rowid")
    .all() as Array<{ userId: string; details: string; organizationId: string }>;

  it('audits each change with the keys that changed and their old and new values', async () => {
    const before = repo.get(ORG);
    const residency = before?.residency === 'eu' ? 'us' : 'eu';
    const response = await patch({ residency, encryptionAtRest: true, kmsProvider: 'local' });

    expect(response.statusCode).toBe(200);
    const recorded = entries();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ userId: 'u-settings', organizationId: ORG });
    expect(JSON.parse(recorded[0]?.details ?? '{}')).toEqual({
      changed: ['residency'],
      from: { residency: before?.residency },
      to: { residency },
    });
    expect(audit.verify().valid).toBe(true);
  });

  it('refuses a key provider that has no adapter, or turning encryption off, and changes nothing', async () => {
    const before = repo.get(ORG);
    const provider = await patch({ kmsProvider: 'aws-sm' });
    expect(provider.statusCode).toBe(422);
    expect(provider.json().error.code).toBe('KMS_PROVIDER_UNAVAILABLE');
    const encryption = await patch({ encryptionAtRest: false, residency: 'eu' });
    expect(encryption.statusCode).toBe(422);
    expect(encryption.json().error.code).toBe('ENCRYPTION_ALWAYS_ON');
    expect(repo.get(ORG)).toEqual(before);
    expect(entries()).toEqual([]);
  });

  it('records nothing for a PATCH that changes nothing', async () => {
    const current = repo.get(ORG);
    expect((await patch({ residency: current?.residency })).statusCode).toBe(200);
    expect(entries()).toEqual([]);
  });

  it('changes nothing when the audit write is refused', async () => {
    const before = repo.get(ORG);
    lockStatementOnce(db, 'INSERT INTO audit_entries');
    const refused = await patch({ residency: before?.residency === 'eu' ? 'us' : 'eu' });
    expect(refused.statusCode).toBe(503);
    expect(repo.get(ORG)).toEqual(before);
    expect(auditActions(db, 'org.settings_update')).toBe(0);
  });
});
