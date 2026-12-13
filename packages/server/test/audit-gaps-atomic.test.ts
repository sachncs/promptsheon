import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTestDb } from './helpers/db.js';
import { auditActions, lockStatementOnce } from './helpers/db-lock.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';
import { AuditChain } from '../src/audit/chain.js';
import { platformOperatorCheck } from '../src/middleware/admin.js';
import { rowChangeCounter } from '../src/db/busy.js';
import { SpendAdmissionScopes } from '../src/hardening/spend-admissions.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerVaultRoutes } from '../src/routes/vault.js';
import { registerRetentionRoutes } from '../src/routes/retention.js';
import { registerTeamRoutes } from '../src/routes/team.js';
import { registerReleaseRoutes } from '../src/routes/release.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';
import { RetentionSweeper } from '../src/scheduler/retention-sweeper.js';
import { SsoConfigRepo, TeamRepo } from '../src/repos/team.js';
import { UserRepo } from '../src/repos/user.js';
import { MembershipRepo } from '../src/repos/org.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { ReleaseService } from '../src/application/release-service.js';
import { releaseManifestHash, signedReleaseMessage } from '../src/application/release-signing.js';
import { InboxService } from '../src/application/inbox-service.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { RedTeamStore } from '../src/repos/red-team.js';

const SCIM_TOKEN = 'scim-test-token';
const SCIM = { authorization: `Bearer ${SCIM_TOKEN}` };
const AUDIT_WRITE = 'INSERT INTO audit_entries';

function count(db: Database.Database, sql: string, ...params: unknown[]): number {
  return (db.prepare(`SELECT count(*) AS count FROM (${sql})`).get(...params) as { count: number }).count;
}

/** The details of the one audit entry that records `action`. */
function detailsOf(db: Database.Database, action: string): Record<string, unknown> {
  const rows = db.prepare('SELECT details FROM audit_entries WHERE action = ?').all(action) as Array<{ details: string }>;
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0]!.details) as Record<string, unknown>;
}

/** An app whose requests come from the tenant's admin, refusing a locked write with 503 DATABASE_BUSY as production does. */
async function adminApp(db: Database.Database, tenant: SeededTenant, register: (app: FastifyInstance) => void | Promise<void>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
  app.addHook('preHandler', (request, _reply, done) => {
    request.userId = tenant.userId;
    request.orgContext = { userId: tenant.userId, orgId: tenant.orgId, role: 'admin' };
    done();
  });
  await register(app);
  await app.ready();
  return app;
}

/** Expects a request refused under the lock: a 503 DATABASE_BUSY and no entry recording `action`. */
function expectRefused(db: Database.Database, response: { statusCode: number; json: () => unknown }, action: string): void {
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ error: { code: 'DATABASE_BUSY' } });
  expect(auditActions(db, action)).toBe(0);
}

let db: Database.Database;
let audit: AuditChain;
let tenant: SeededTenant;
let app: FastifyInstance | undefined;

beforeEach(() => {
  db = buildTestDb();
  audit = new AuditChain(db);
  tenant = seedTenant(db, 'gaps');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  db.close();
});

describe('vault routes', () => {
  let vault: VaultRepo;

  beforeEach(async () => {
    vault = new VaultRepo(db, new LocalKms(db));
    app = await adminApp(db, tenant, (instance) => registerVaultRoutes(instance, {
      vaultRepo: vault,
      orgExportService: new OrgExportService(db, vault),
      costRollupRepo: new CostRollupRepo(db),
      searchRepo: new SearchRepo(db),
      kms: vault.kms,
      auditChain: audit,
      adminOnly: () => true,
      // The tenant's organization operates the platform here, as PROMPTSHEON_OPERATOR_ORG_ID would name it.
      platformOperator: platformOperatorCheck(() => tenant.orgId, (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId)),
      // These tests export nothing, so the directory is never written.
      exportDirectory: '/nonexistent/promptsheon-exports',
    }));
  });

  const setSecret = (name: string, value: string) =>
    app!.inject({ method: 'POST', url: '/api/vault/secrets', payload: { organizationId: tenant.orgId, name, value } });
  const rotate = (payload: object = { label: 'quarterly' }) => app!.inject({ method: 'POST', url: '/api/vault/keys/rotate', payload });
  const activeFingerprint = (): string | undefined => vault.listKeyring().find((key) => key.active)?.fingerprint;
  const fingerprints = (): string[] => vault.list(tenant.orgId).map((secret) => secret.fingerprint);

  it('records a purge request on the hash chain, so the chain still verifies around it', async () => {
    audit.append({ userId: tenant.userId, action: 'before', resource: 'test', details: '{}', resourceKind: 'test', resourceId: 'before' });

    const purged = await app!.inject({ method: 'POST', url: `/api/orgs/${tenant.orgId}/purge` });

    expect(purged.statusCode).toBe(200);
    const { purgeId, queuedAt } = purged.json<{ purgeId: string; queuedAt: string }>();
    const entry = db.prepare("SELECT user_id AS userId, resource_id AS resourceId, details, timestamp, entry_hash AS entryHash FROM audit_entries WHERE action = 'org.purge.queued'").get() as Record<string, string>;
    expect(entry).toMatchObject({ userId: tenant.userId, resourceId: tenant.orgId, timestamp: queuedAt });
    expect(JSON.parse(entry['details']!)).toEqual({ purgeId });
    expect(entry['entryHash']).toMatch(/^[0-9a-f]{64}$/);
    expect(audit.getChainState().lastHash).toBe(entry['entryHash']);
    audit.append({ userId: tenant.userId, action: 'after', resource: 'test', details: '{}', resourceKind: 'test', resourceId: 'after' });
    expect(audit.verify()).toEqual({ valid: true });
  });

  it('audits a stored secret by name and never its value, and stores nothing when the audit write is refused', async () => {
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await setSecret('provider/key', 'hunter2-secret'), 'vault.secret_set');
    expect(vault.resolve(tenant.orgId, 'provider/key')).toBeNull();

    const stored = await setSecret('provider/key', 'hunter2-secret');
    expect(stored.statusCode).toBe(201);
    const { id } = stored.json<{ id: string }>();
    expect(detailsOf(db, 'vault.secret_set')).toEqual({ organizationId: tenant.orgId, secretId: id, name: 'provider/key', fingerprint: activeFingerprint() });
    expect(JSON.stringify(db.prepare('SELECT * FROM audit_entries').all())).not.toContain('hunter2-secret');
    expect(audit.verify().valid).toBe(true);
  });

  it('keeps the old key in force and every secret on it when the audit write of a rotation is refused, and the retry rotates once', async () => {
    await setSecret('provider/key', 'kept');
    const retired = activeFingerprint();
    const keys = vault.listKeyring().length;

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await rotate(), 'vault.key_rotate');
    expect(activeFingerprint()).toBe(retired);
    expect(vault.listKeyring()).toHaveLength(keys);
    expect(fingerprints()).toEqual([retired]);

    const rotated = await rotate();
    expect(rotated.statusCode).toBe(200);
    const next = rotated.json<{ key: { fingerprint: string }; reencrypted: number }>();
    expect(next.reencrypted).toBe(1);
    expect(detailsOf(db, 'vault.key_rotate')).toEqual({
      scope: 'platform',
      operatorOrganizationId: tenant.orgId,
      label: 'quarterly',
      retiredFingerprint: retired,
      fingerprint: next.key.fingerprint,
      reencrypted: 1,
      organizations: 1,
    });
    expect(fingerprints()).toEqual([next.key.fingerprint]);
    expect(vault.resolve(tenant.orgId, 'provider/key')).toBe('kept');
  });

  it('makes no new key when re-encrypting the secrets is refused, so the retry moves every secret off the retired key', async () => {
    await setSecret('provider/key', 'kept');
    const retired = activeFingerprint();
    const keys = vault.listKeyring().length;

    lockStatementOnce(db, 'UPDATE vault_secrets SET ciphertext');
    expectRefused(db, await rotate(), 'vault.key_rotate');
    // Were the rotation committed apart from the re-encrypt, the retry would retire the fresh key
    // instead and move nothing, leaving the secret on the key the caller meant to retire.
    expect(activeFingerprint()).toBe(retired);
    expect(vault.listKeyring()).toHaveLength(keys);
    expect(fingerprints()).toEqual([retired]);
    expect(vault.resolve(tenant.orgId, 'provider/key')).toBe('kept');

    const next = (await rotate()).json<{ key: { fingerprint: string }; reencrypted: number }>();
    expect(next.reencrypted).toBe(1);
    expect(fingerprints()).toEqual([next.key.fingerprint]);
    expect(vault.listKeyring()).toHaveLength(keys + 1);
  });

  it('rotateActiveKey on its own keeps neither the new key nor any moved secret when the re-encrypt is refused', async () => {
    await setSecret('provider/key', 'kept');
    const retired = activeFingerprint();
    const keys = vault.listKeyring().length;

    lockStatementOnce(db, 'UPDATE vault_secrets SET ciphertext');
    expect(() => vault.rotateActiveKey('quarterly', true)).toThrow(/database is locked/);
    expect(activeFingerprint()).toBe(retired);
    expect(vault.listKeyring()).toHaveLength(keys);
    expect(fingerprints()).toEqual([retired]);
  });
});

describe('PUT /api/orgs/:id/retention', () => {
  it('audits the old and new retention, and changes nothing when the audit write is refused', async () => {
    const sweeper = new RetentionSweeper(db, audit);
    app = await adminApp(db, tenant, (instance) => registerRetentionRoutes(instance, { sweeper, auditChain: audit, adminOnly: () => true }));
    const before = sweeper.retentionDaysFor(tenant.orgId);
    const put = () => app!.inject({ method: 'PUT', url: `/api/orgs/${tenant.orgId}/retention`, payload: { organizationId: tenant.orgId, days: 7 } });

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await put(), 'org.retention_update');
    expect(sweeper.retentionDaysFor(tenant.orgId)).toBe(before);

    expect((await put()).statusCode).toBe(200);
    expect(sweeper.retentionDaysFor(tenant.orgId)).toBe(7);
    expect(detailsOf(db, 'org.retention_update')).toEqual({ organizationId: tenant.orgId, previousDays: before, days: 7 });
  });
});

describe('team and SCIM routes', () => {
  let vault: VaultRepo;
  let memberships: MembershipRepo;
  let users: UserRepo;
  let teams: TeamRepo;
  let sso: SsoConfigRepo;

  beforeEach(async () => {
    vault = new VaultRepo(db, new LocalKms(db));
    memberships = new MembershipRepo(db);
    users = new UserRepo(db);
    teams = new TeamRepo(db);
    sso = new SsoConfigRepo(db);
    app = await adminApp(db, tenant, (instance) => registerTeamRoutes(instance, {
      teamRepo: teams,
      ssoConfigRepo: sso,
      auditChain: audit,
      scimBearerToken: SCIM_TOKEN,
      userRepo: users,
      membershipRepo: memberships,
      vaultRepo: vault,
    }));
  });

  const isMember = (userId: string): boolean => memberships.findOrgMembers(tenant.orgId).some((member) => member.userId === userId);
  /** A second admin, so deactivating the tenant's seeded admin does not leave the organization without one. */
  const addSecondAdmin = (): void => {
    users.createInOrg({ email: 'second.admin@gaps.test', name: 'Second Admin' }, tenant.orgId);
    const second = users.findByEmailInOrg('second.admin@gaps.test', tenant.orgId);
    if (!second) throw new Error('second admin was not created');
    memberships.addOrgMember(tenant.orgId, second.id, 'admin');
  };
  const patch = (userId: string, value: boolean) => app!.inject({
    method: 'PATCH', url: `/api/scim/v2/Users/${userId}`, headers: SCIM,
    payload: { Operations: [{ op: 'replace', path: 'active', value }] },
  });

  it('deactivates no one when the audit write of a SCIM PATCH is refused, and audits the retry', async () => {
    addSecondAdmin();
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await patch(tenant.userId, false), 'scim.user_patch');
    expect(isMember(tenant.userId)).toBe(true);

    const patched = await patch(tenant.userId, false);
    expect(patched.statusCode).toBe(200);
    expect(patched.json<{ active: boolean }>().active).toBe(false);
    expect(isMember(tenant.userId)).toBe(false);
    expect(detailsOf(db, 'scim.user_patch')).toEqual({ organizationId: tenant.orgId, wasActive: true, active: false });
  });

  it('records nothing for a SCIM PATCH that sets no active state', async () => {
    const patched = await app!.inject({
      method: 'PATCH', url: `/api/scim/v2/Users/${tenant.userId}`, headers: SCIM,
      payload: { Operations: [{ op: 'replace', path: 'displayName', value: 'Renamed' }] },
    });
    expect(patched.statusCode).toBe(200);
    expect(auditActions(db, 'scim.user_patch')).toBe(0);
  });

  it('provisions no SCIM user or membership when the audit write is refused', async () => {
    const provision = () => app!.inject({
      method: 'POST', url: '/api/scim/v2/Users', headers: SCIM,
      payload: { userName: 'new.person', emails: [{ value: 'new.person@gaps.test', primary: true }] },
    });
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await provision(), 'scim.user_create');
    expect(users.findByEmailInOrg('new.person@gaps.test', tenant.orgId)).toBeNull();

    expect((await provision()).statusCode).toBe(201);
    const created = users.findByEmailInOrg('new.person@gaps.test', tenant.orgId);
    expect(created && isMember(created.id)).toBe(true);
    expect(auditActions(db, 'scim.user_create')).toBe(1);
  });

  it('creates no team when its audit write is refused', async () => {
    const create = () => app!.inject({ method: 'POST', url: '/api/teams', payload: { name: 'Core', slug: 'core' } });
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await create(), 'team.create');
    expect(teams.listByOrg(tenant.orgId)).toEqual([]);

    expect((await create()).statusCode).toBe(201);
    expect(teams.listByOrg(tenant.orgId)).toHaveLength(1);
    expect(auditActions(db, 'team.create')).toBe(1);
  });

  it('adds no team member when the audit write is refused', async () => {
    const team = (await app!.inject({ method: 'POST', url: '/api/teams', payload: { name: 'Core', slug: 'core' } })).json<{ id: string }>();
    const members = (): number => count(db, 'SELECT 1 FROM team_members WHERE team_id = ?', team.id);
    const add = () => app!.inject({ method: 'POST', url: `/api/teams/${team.id}/members`, payload: { userId: tenant.userId } });

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await add(), 'team.add_member');
    expect(members()).toBe(0);

    expect((await add()).statusCode).toBe(201);
    expect(members()).toBe(1);
    expect(auditActions(db, 'team.add_member')).toBe(1);
  });

  it('keeps neither the OIDC configuration nor its client secret when the audit write is refused', async () => {
    const configure = () => app!.inject({
      method: 'POST', url: '/api/auth/oidc/config',
      payload: { provider: 'okta', issuer: 'https://idp.example.test', clientId: 'client', clientSecret: 'oidc-client-secret-value' },
    });
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await configure(), 'sso.config_update');
    expect(sso.get(tenant.orgId)).toBeNull();
    expect(vault.resolve(tenant.orgId, 'oidc-client-secret')).toBeNull();

    expect((await configure()).statusCode).toBe(200);
    expect(sso.get(tenant.orgId)?.provider).toBe('okta');
    expect(vault.resolve(tenant.orgId, 'oidc-client-secret')).toBe('oidc-client-secret-value');
    expect(auditActions(db, 'sso.config_update')).toBe(1);
  });
});

describe('release routes', () => {
  let releases: ReleaseRepo;
  let overlays: ReleaseOverlayRepo;
  let signingKeys: SigningKeyRepo;
  let capabilityId: string;

  /** Inserts a release of the tenant's capability at `version` with `status`, returning its id. */
  const seedReleaseAt = (version: number, status: string): string => {
    const id = randomUUID();
    db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at)
      VALUES (?, ?, ?, '{}', 'dev', ?, '2026-01-01T00:00:00Z')`).run(id, capabilityId, version, status);
    return id;
  };

  beforeEach(async () => {
    // Releases are created against a capability addressed by UUID.
    capabilityId = randomUUID();
    db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'cap', '', '2026-01-01', '2026-01-01')").run(capabilityId, tenant.projectId);
    releases = new ReleaseRepo(db);
    overlays = new ReleaseOverlayRepo(db);
    signingKeys = new SigningKeyRepo(db);
    app = await adminApp(db, tenant, (instance) => registerReleaseRoutes(instance, releases, {
      manifestRepo: new ManifestRepo(db),
      auditChain: audit,
      overlayRepo: overlays,
      signingKeyRepo: signingKeys,
      releaseService: new ReleaseService(releases, new ManifestRepo(db), audit, { voterRole: (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId) }),
    }));
  });

  it('signs no release when the audit write of its signature is refused, and audits the retry', async () => {
    const releaseId = seedReleaseAt(1, 'approved');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = signingKeys.create({ organizationId: tenant.orgId, label: 'operator', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), createdBy: tenant.userId });
    const signedAt = new Date().toISOString();
    const signature = sign(null, signedReleaseMessage({ releaseId, manifestHash: releaseManifestHash('{}'), timestamp: signedAt }), privateKey).toString('base64');
    const signRelease = () => app!.inject({ method: 'POST', url: `/api/releases/${releaseId}/sign`, payload: { keyId: key.id, signature, signedAt } });

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await signRelease(), 'release.sign');
    expect(releases.findByIdInOrg(releaseId, tenant.orgId)?.signature ?? null).toBeNull();

    expect((await signRelease()).statusCode).toBe(200);
    expect(releases.findByIdInOrg(releaseId, tenant.orgId)?.signature).toBe(signature);
    expect(detailsOf(db, 'release.sign')).toEqual({ releaseId, keyId: key.id, signedAt });
  });

  it('saves no overlay when its audit write is refused, and audits the keys it sets but not their values', async () => {
    const releaseId = seedReleaseAt(1, 'active');
    const put = () => app!.inject({ method: 'PUT', url: `/api/releases/${releaseId}/overlay?environment=staging`, payload: { patch: { temperature: 0.2, systemPrompt: 'overlay-only-value' } } });

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await put(), 'release.overlay_update');
    expect(overlays.get(releaseId, 'staging')).toBeNull();

    expect((await put()).statusCode).toBe(200);
    expect(overlays.get(releaseId, 'staging')?.patch).toEqual({ temperature: 0.2, systemPrompt: 'overlay-only-value' });
    expect(detailsOf(db, 'release.overlay_update')).toEqual({ releaseId, environment: 'staging', keys: ['systemPrompt', 'temperature'] });
    expect(JSON.stringify(db.prepare('SELECT details FROM audit_entries').all())).not.toContain('overlay-only-value');
  });

  it('creates no release, manifest or transition when the audit write of a new release is refused', async () => {
    const create = () => app!.inject({
      method: 'POST', url: '/api/releases',
      payload: { capabilityId, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify({ id: 'm-1' }), environment: 'dev' },
    });
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await create(), 'release.create');
    expect(count(db, 'SELECT 1 FROM releases WHERE capability_id = ?', capabilityId)).toBe(0);
    expect(count(db, 'SELECT 1 FROM release_transitions')).toBe(0);

    expect((await create()).statusCode).toBe(201);
    expect(count(db, 'SELECT 1 FROM releases WHERE capability_id = ?', capabilityId)).toBe(1);
    expect(count(db, 'SELECT 1 FROM release_transitions')).toBe(1);
    expect(auditActions(db, 'release.create')).toBe(1);
  });

  it('rolls nothing back when the audit write of a rollback is refused', async () => {
    const previous = seedReleaseAt(1, 'rolled_back');
    const current = seedReleaseAt(2, 'active');
    const statuses = () => [previous, current].map((id) => releases.findByIdInOrg(id, tenant.orgId)?.status);
    const rollBack = () => app!.inject({ method: 'POST', url: `/api/releases/${current}/rollback`, payload: {} });

    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await rollBack(), 'release.rollback');
    expect(statuses()).toEqual(['rolled_back', 'active']);

    expect((await rollBack()).statusCode).toBe(200);
    expect(statuses()).toEqual(['active', 'rolled_back']);
    expect(auditActions(db, 'release.rollback')).toBe(1);
  });
});

describe('InboxService under a lock on the audit write', () => {
  it('leaves a paused run paused when the audit write of a decision is refused', () => {
    const jobs = new ExecutionJobRepo(db);
    const service = new DurableExecutionService(jobs, { get: async () => { throw new Error('not used'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db));
    const inbox = new InboxService(service, audit);
    jobs.enqueue({ id: 'run-1', organizationId: tenant.orgId, manifestRun: { manifestHash: 'm'.repeat(64), environment: 'dev', releaseId: null, preview: false, traceId: null }, inputHash: 'h', inputJson: '{}', idempotencyKey: 'run-1' });
    const claimed = jobs.claimNext('worker-1', 60_000);
    if (!claimed) throw new Error('the run was not claimed');
    jobs.pause(tenant.orgId, 'run-1', { owner: 'worker-1', attempt: claimed.attempts }, 'drifted');

    lockStatementOnce(db, AUDIT_WRITE);
    expect(() => inbox.decide(tenant.orgId, 'run-1', 'resume', tenant.userId)).toThrow('database is locked');
    expect(jobs.get(tenant.orgId, 'run-1').state).toBe('paused');
    expect(auditActions(db, 'execution.resumed')).toBe(0);

    expect(inbox.decide(tenant.orgId, 'run-1', 'resume', tenant.userId).state).not.toBe('paused');
    expect(auditActions(db, 'execution.resumed')).toBe(1);
  });

  it('leaves a red-team finding open when the audit write of its acknowledgement is refused', () => {
    const store = new RedTeamStore(db);
    const inbox = new InboxService({ listPaused: () => [], decidePaused: () => { throw new Error('not used'); } }, audit, store);
    const campaign = store.startCampaign({ organizationId: tenant.orgId, capabilityId: tenant.capabilityId, capabilityVersionId: 'cv-1', releaseId: null, trigger: 'manual', trials: 1, withBaseline: false, createdBy: tenant.userId });
    const finding = store.addFinding({ organizationId: tenant.orgId, campaignId: campaign.id, capabilityId: tenant.capabilityId, attackId: 'a-1', category: 'injection', detail: 'got through', caseId: null });

    lockStatementOnce(db, AUDIT_WRITE);
    expect(() => inbox.acknowledgeFinding(tenant.orgId, finding.id, tenant.userId)).toThrow('database is locked');
    expect(store.finding(tenant.orgId, finding.id)?.status).toBe('open');

    inbox.acknowledgeFinding(tenant.orgId, finding.id, tenant.userId);
    expect(store.finding(tenant.orgId, finding.id)?.status).toBe('acknowledged');
    expect(auditActions(db, 'red-team.finding.acknowledged')).toBe(1);
  });
});
