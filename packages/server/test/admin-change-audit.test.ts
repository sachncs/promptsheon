import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTestDb } from './helpers/db.js';
import { auditActions, lockStatementOnce } from './helpers/db-lock.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';
import { AuditChain } from '../src/audit/chain.js';
import { rowChangeCounter } from '../src/db/busy.js';
import { SpendAdmissionScopes } from '../src/hardening/spend-admissions.js';
import { CedarAuthorizer, installDefaultAuthorizer } from '../src/policy/gate.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerOrgTeamRoutes } from '../src/routes/org-team.js';
import { registerRepoRoutes } from '../src/routes/repo.js';
import { registerVaultRoutes } from '../src/routes/vault.js';
import { MembershipRepo, OrgRepo, TeamRepo } from '../src/repos/org.js';
import { RepoRepo } from '../src/repos/repo.js';
import { BranchRepo } from '../src/repos/branch.js';
import { TagRepo } from '../src/repos/tag.js';
import { CommitRepo } from '../src/repos/commit.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { RepoStore } from '../src/repos/repo-store.js';
import { RepositoryService } from '../src/application/repository-service.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';

/**
 * Administrative changes that must each leave one entry on the hash-linked audit chain, written in
 * the same transaction as the change: organization membership, repository protection settings and
 * organization exports.
 */

const AUDIT_WRITE = 'INSERT INTO audit_entries';

interface RecordedEntry {
  userId: string;
  resource: string;
  resourceKind: string;
  resourceId: string;
  organizationId: string;
  details: Record<string, unknown>;
}

/** The entries recording `action`, oldest first, with their details parsed. */
function entriesOf(db: Database.Database, action: string): RecordedEntry[] {
  const rows = db.prepare(`
    SELECT user_id AS userId, resource, resource_kind AS resourceKind, resource_id AS resourceId,
           organization_id AS organizationId, details
    FROM audit_entries WHERE action = ? ORDER BY rowid
  `).all(action) as Array<Omit<RecordedEntry, 'details'> & { details: string }>;
  return rows.map((row) => ({ ...row, details: JSON.parse(row.details) as Record<string, unknown> }));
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

/** An app whose requests come from the tenant's admin, refusing a locked write with 503 DATABASE_BUSY as production does. */
async function adminApp(register: (instance: FastifyInstance) => void | Promise<void>): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  registerErrorHandler(instance, { rowChanges: rowChangeCounter(db), spendAdmissions: new SpendAdmissionScopes() });
  instance.addHook('preHandler', (request, _reply, done) => {
    request.userId = tenant.userId;
    request.orgContext = { userId: tenant.userId, orgId: tenant.orgId, role: 'admin' };
    done();
  });
  await register(instance);
  await instance.ready();
  return instance;
}

beforeEach(() => {
  db = buildTestDb();
  audit = new AuditChain(db);
  tenant = seedTenant(db, 'admin-audit');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  db.close();
});

describe('organization members', () => {
  const MEMBER = 'user-colleague';
  let memberships: MembershipRepo;

  beforeEach(async () => {
    // The colleague's home organization is the tenant's, so its admin may give them a role there.
    db.prepare("INSERT INTO users (id, email, name, org_id, created_at, updated_at) VALUES (?, 'c@example.test', 'c', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
      .run(MEMBER, tenant.orgId);
    memberships = new MembershipRepo(db);
    // The routes are Cedar-gated, as in production, where the boot sequence installs the policy.
    const authorizer = new CedarAuthorizer({});
    authorizer.load();
    installDefaultAuthorizer(authorizer);
    app = await adminApp((instance) => registerOrgTeamRoutes(instance, {
      orgRepo: new OrgRepo(db), teamRepo: new TeamRepo(db), membershipRepo: memberships, auditChain: audit,
    }));
  });

  const setRole = (role: string) =>
    app!.inject({ method: 'POST', url: `/api/orgs/${tenant.orgId}/members`, payload: { userId: MEMBER, role } });
  const remove = (userId = MEMBER) => app!.inject({ method: 'DELETE', url: `/api/orgs/${tenant.orgId}/members/${userId}` });

  it('audits adding a member, changing their role and removing them, with the role before and after', async () => {
    expect((await setRole('editor')).statusCode).toBe(201);
    expect((await setRole('approver')).statusCode).toBe(201);
    // Setting the role the member already holds changes nothing, so it records nothing.
    expect((await setRole('approver')).statusCode).toBe(201);
    expect((await remove()).statusCode).toBe(204);

    const recorded = {
      userId: tenant.userId, resource: 'org_member', resourceKind: 'org_member', resourceId: `${tenant.orgId}:${MEMBER}`, organizationId: tenant.orgId,
    };
    expect(entriesOf(db, 'org.add_member')).toEqual([{ ...recorded, details: { orgId: tenant.orgId, userId: MEMBER, role: 'editor' } }]);
    expect(entriesOf(db, 'org.update_member_role')).toEqual([{ ...recorded, details: { orgId: tenant.orgId, userId: MEMBER, from: 'editor', to: 'approver' } }]);
    expect(entriesOf(db, 'org.remove_member')).toEqual([{ ...recorded, details: { orgId: tenant.orgId, userId: MEMBER, role: 'approver' } }]);
    expect(audit.verify()).toEqual({ valid: true });
  });

  it('promotes a member to admin and audits it', async () => {
    expect((await setRole('editor')).statusCode).toBe(201);
    const promoted = await setRole('admin');
    expect(promoted.statusCode).toBe(201);
    expect(memberships.findOrgRole(tenant.orgId, MEMBER)).toBe('admin');
    expect(entriesOf(db, 'org.update_member_role').map((entry) => entry.details)).toEqual([{ orgId: tenant.orgId, userId: MEMBER, from: 'editor', to: 'admin' }]);
  });

  it('records nothing for a refused change: the last admin kept, or a user who is not a member', async () => {
    expect((await remove(tenant.userId)).statusCode).toBe(409);
    expect((await remove()).statusCode).toBe(404);
    expect(db.prepare("SELECT count(*) AS count FROM audit_entries WHERE action LIKE 'org.%member%'").get()).toEqual({ count: 0 });
  });

  it('keeps no membership change when its audit entry is refused', async () => {
    // Each lock is lifted before the next request, as `lockStatementOnce` arms one statement per spy.
    const refused = async (request: () => Promise<{ statusCode: number; json: () => unknown }>, action: string) => {
      lockStatementOnce(db, AUDIT_WRITE);
      const r = await request(); console.log('BODY', JSON.stringify(r.json())); expectRefused(db, r, action);
      vi.restoreAllMocks();
    };
    await refused(() => setRole('editor'), 'org.add_member');
    expect(memberships.findOrgRole(tenant.orgId, MEMBER)).toBeNull();

    expect((await setRole('editor')).statusCode).toBe(201);
    await refused(() => setRole('admin'), 'org.update_member_role');
    expect(memberships.findOrgRole(tenant.orgId, MEMBER)).toBe('editor');

    await refused(() => remove(), 'org.remove_member');
    expect(memberships.findOrgRole(tenant.orgId, MEMBER)).toBe('editor');
  });
});

describe('repository settings', () => {
  let repoId: string;

  beforeEach(async () => {
    const repoRepo = new RepoRepo(db);
    app = await adminApp((instance) => registerRepoRoutes(instance, {
      repositoryService: new RepositoryService(repoRepo),
      branchRepo: new BranchRepo(db),
      tagRepo: new TagRepo(db),
      commitRepo: new CommitRepo(db),
      signingKeyRepo: new SigningKeyRepo(db),
      repoStore: new RepoStore(db),
      auditChain: audit,
    }));
    const created = await app.inject({
      method: 'POST',
      url: '/api/repos',
      payload: { workspaceId: tenant.workspaceId, name: 'triage', minApprovers: 1, requireSignedReleases: false },
    });
    expect(created.statusCode).toBe(201);
    repoId = created.json<{ id: string }>().id;
  });

  const patch = (payload: object) => app!.inject({ method: 'PATCH', url: `/api/repos/${repoId}`, payload });
  const settings = () => app!.inject({ method: 'GET', url: `/api/repos/${repoId}` }).then((res) => res.json<Record<string, unknown>>());

  it('audits a change to its protections with each changed setting and its old and new value', async () => {
    const res = await patch({ minApprovers: 2, requireSignedReleases: true, defaultBranch: 'release', visibility: 'private' });
    expect(res.statusCode).toBe(200);

    expect(entriesOf(db, 'repo.settings_update')).toEqual([{
      userId: tenant.userId,
      resource: 'repository',
      resourceKind: 'repository',
      resourceId: repoId,
      organizationId: tenant.orgId,
      // Visibility was already private, so it is not listed.
      details: {
        changed: ['defaultBranch', 'minApprovers', 'requireSignedReleases'],
        from: { defaultBranch: 'main', minApprovers: 1, requireSignedReleases: false },
        to: { defaultBranch: 'release', minApprovers: 2, requireSignedReleases: true },
      },
    }]);
    expect(audit.verify()).toEqual({ valid: true });
  });

  it('notes a changed description without copying it, and records nothing for a PATCH that changes nothing', async () => {
    expect((await patch({ minApprovers: 1 })).statusCode).toBe(200);
    expect(auditActions(db, 'repo.settings_update')).toBe(0);

    expect((await patch({ description: 'internal triage notes' })).statusCode).toBe(200);
    const [entry] = entriesOf(db, 'repo.settings_update');
    expect(entry?.details).toEqual({ changed: ['description'], from: {}, to: {} });
  });

  it('keeps the settings unchanged when the audit entry is refused', async () => {
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await patch({ minApprovers: 0, requireSignedReleases: true }), 'repo.settings_update');
    expect(await settings()).toMatchObject({ minApprovers: 1, requireSignedReleases: false });
  });
});

describe('organization export', () => {
  let dataDirectory: string;
  let exportDirectory: string;

  beforeEach(async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'admin-audit-export-'));
    exportDirectory = join(dataDirectory, 'exports');
    const vault = new VaultRepo(db, new LocalKms(db));
    app = await adminApp((instance) => registerVaultRoutes(instance, {
      vaultRepo: vault,
      orgExportService: new OrgExportService(db, vault),
      costRollupRepo: new CostRollupRepo(db),
      searchRepo: new SearchRepo(db),
      kms: vault.kms,
      auditChain: audit,
      adminOnly: () => true,
      platformOperator: () => false,
      exportDirectory,
    }));
  });

  afterEach(() => {
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  const exportOrg = () => app!.inject({ method: 'POST', url: `/api/orgs/${tenant.orgId}/export` });

  it('audits who exported which organization, with the file digest and row counts and never its contents', async () => {
    const res = await exportOrg();
    expect(res.statusCode).toBe(202);
    const exported = res.json<{ id: string; sha256: string; rowCount: Record<string, number> }>();

    expect(entriesOf(db, 'org.export')).toEqual([{
      userId: tenant.userId,
      resource: 'org_export',
      resourceKind: 'org_export',
      resourceId: exported.id,
      organizationId: tenant.orgId,
      details: { organizationId: tenant.orgId, exportId: exported.id, sha256: exported.sha256, rowCount: exported.rowCount },
    }]);
    expect(exported.rowCount['workspaces']).toBe(1);
    expect(audit.verify()).toEqual({ valid: true });
  });

  it('keeps neither the export record nor its file when the audit entry is refused', async () => {
    lockStatementOnce(db, AUDIT_WRITE);
    expectRefused(db, await exportOrg(), 'org.export');
    expect(db.prepare('SELECT count(*) AS count FROM org_exports').get()).toEqual({ count: 0 });
    expect(readdirSync(exportDirectory)).toEqual([]);
  });
});
