import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerReleaseRoutes } from '../src/routes/release.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { AuditChain } from '../src/audit/chain.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { ReleaseService } from '../src/application/release-service.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerErrorHandler } from '../src/routes/error-handler.js';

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

function makeRelease(repo: ReleaseRepo, capabilityId: string, environment: string, version: number, createdBy: string): string {
  const result = repo.create({
    capabilityId,
    capabilityVersion: version,
    capabilityVersionId: null,
    manifest: JSON.stringify({ systemPrompt: 'x' }),
    environment,
    createdBy,
    canaryPercent: 0,
  });
  return (result as { id: string }).id;
}

describe('POST /api/releases/:id/rollback', () => {
  let app: FastifyInstance;
  let repo: ReleaseRepo;
  let db: ReturnType<typeof import('better-sqlite3')>;

  beforeEach(async () => {
    const Database = (await import('better-sqlite3')).default;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    db.prepare(`
      INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at)
      VALUES ('ws1', 'ws', '', 'legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run();
    db.prepare(`
      INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
      VALUES ('proj1', 'ws1', 'P', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run();
    db.prepare(`
      INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
      VALUES ('cap1', 'proj1', 'C', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('00000000-0000-4000-8000-000000000001', 'proj1', 'Local release test', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run();
    db.prepare(`
      INSERT INTO capability_versions (id, capability_id, version, manifest, created_at)
      VALUES ('cv1', 'cap1', 1, '{}', '2026-01-01T00:00:00Z'),
             ('cv2', 'cap1', 2, '{}', '2026-01-01T00:00:00Z'),
             ('cv3', 'cap1', 3, '{}', '2026-01-01T00:00:00Z')
    `).run();
    repo = new ReleaseRepo(db);
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as unknown as { agentOrgId: string }).agentOrgId = 'legacy';
    });
    registerErrorHandler(app);
    await app.register(async (instance) => {
      await registerReleaseRoutes(instance, repo, {
        manifestRepo: new ManifestRepo(db),
        auditChain: new AuditChain(db),
        overlayRepo: new ReleaseOverlayRepo(db),
        signingKeyRepo: new SigningKeyRepo(db),
        releaseService: new ReleaseService(repo, new ManifestRepo(db), new AuditChain(db), { voterRole: (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId) }),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('rejects malformed release identifiers before repository access', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/releases/not-a-uuid/rollback', payload: {} });
    expect(response.statusCode).toBe(422);
  });

  it('creates a draft release and persists its initial transition for local system auth', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/releases',
      payload: {
        capabilityId: '00000000-0000-4000-8000-000000000001',
        capabilityVersion: 1,
        capabilityVersionId: null,
        manifest: JSON.stringify({ id: 'manifest-1' }),
        environment: 'dev',
      },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { id: string; status: string };
    expect(body.status).toBe('draft');
    expect(repo.listTransitions(body.id)).toEqual([
      expect.objectContaining({ releaseId: body.id, toStatus: 'draft', actorId: 'api' }),
    ]);
  });

  it('refuses a capabilityVersionId that is not the named version of the release\'s capability in its organization', async () => {
    const CAPABILITY = '00000000-0000-4000-8000-000000000001';
    const OWN = '00000000-0000-4000-8000-0000000000a1';
    const OTHER_CAPABILITY = '00000000-0000-4000-8000-0000000000a2';
    const FOREIGN = '00000000-0000-4000-8000-0000000000a3';
    db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws2', 'ws', '', 'other-org', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj2', 'ws2', 'P', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap-foreign', 'proj2', 'F', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO capability_versions (id, capability_id, version, manifest, created_at) VALUES (?, ?, 1, '{}', '2026-01-01T00:00:00Z'), (?, 'cap1', 4, '{}', '2026-01-01T00:00:00Z'), (?, 'cap-foreign', 1, '{}', '2026-01-01T00:00:00Z')`)
      .run(OWN, CAPABILITY, OTHER_CAPABILITY, FOREIGN);
    const create = (capabilityVersionId: string, capabilityVersion = 1) => app.inject({
      method: 'POST',
      url: '/api/releases',
      payload: { capabilityId: CAPABILITY, capabilityVersion, capabilityVersionId, manifest: JSON.stringify({ id: 'm' }), environment: 'dev' },
    });

    for (const refused of [await create(FOREIGN), await create(OTHER_CAPABILITY), await create('00000000-0000-4000-8000-0000000000ff'), await create(OWN, 2)]) {
      expect(refused.statusCode).toBe(404);
      expect(refused.json().error.code).toBe('NOT_FOUND');
    }
    expect(repo.findByCapabilityIdInOrg(CAPABILITY, 'legacy')).toEqual([]);

    const created = await create(OWN);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ capabilityVersionId: OWN, capabilityVersion: 1 });
  });

  it('rejects a release with a non-JSON manifest before persistence', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/releases',
      payload: {
        capabilityId: '00000000-0000-4000-8000-000000000001',
        capabilityVersion: 1,
        capabilityVersionId: null,
        manifest: 'not-json',
        environment: 'dev',
      },
    });
    expect(response.statusCode).toBe(422);
  });

  it('rollback to most recent rolled-back release', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    const v3 = makeRelease(repo, 'cap1', 'prod', 3, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');
    repo.updateStatusInOrg(v2, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v3, 'legacy', 'active');
    void v1;

    const response = await app.inject({ method: 'POST', url: `/api/releases/${v3}/rollback`, payload: {} });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { reactivated: { id: string; status: string }; rolledBack: { id: string; status: string } };
    expect(body.reactivated.id).toBe(v2);
    expect(body.reactivated.status).toBe('active');
    expect(body.rolledBack.id).toBe(v3);
    expect(body.rolledBack.status).toBe('rolled_back');
  });

  it('rollback to specific release by toReleaseId', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    const v3 = makeRelease(repo, 'cap1', 'prod', 3, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');
    repo.updateStatusInOrg(v2, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v3, 'legacy', 'active');
    void v2;

    const response = await app.inject({
      method: 'POST',
      url: `/api/releases/${v3}/rollback`,
      payload: { toReleaseId: v1 },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { reactivated: { id: string } };
    expect(body.reactivated.id).toBe(v1);
  });

  it('records release transitions for a manual rollback', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');

    const response = await app.inject({ method: 'POST', url: `/api/releases/${v2}/rollback`, payload: {} });

    expect(response.statusCode).toBe(200);
    expect(repo.listTransitions(v2).map((t) => [t.fromStatus, t.toStatus])).toEqual([['active', 'rolled_back']]);
    expect(repo.listTransitions(v1).map((t) => [t.fromStatus, t.toStatus])).toEqual([['rolled_back', 'active']]);
  });

  it('stores the reason given for a manual rollback on its transitions and audit entry', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');

    const response = await app.inject({ method: 'POST', url: `/api/releases/${v2}/rollback`, payload: { reason: '  error rate doubled  ' } });

    expect(response.statusCode).toBe(200);
    expect(repo.listTransitions(v2).map((t) => t.reason)).toEqual(['error rate doubled']);
    const [entry] = new AuditChain(db).recentPageForOrganization('legacy', { resource: 'release', resourceId: v2, action: 'release.rollback', limit: 10, offset: 0 });
    expect(JSON.parse(entry!.details)).toEqual({ from: v2, to: v1, environment: 'prod', reason: 'error rate doubled' });
  });

  it('refuses a blank rollback reason', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');

    const response = await app.inject({ method: 'POST', url: `/api/releases/${v2}/rollback`, payload: { reason: '   ' } });

    expect(response.statusCode).toBe(422);
    expect(repo.findByIdInOrg(v2, 'legacy')?.status).toBe('active');
  });

  it('previews the release a rollback would bring back, as the rollback picks it', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const v2 = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    const v3 = makeRelease(repo, 'cap1', 'prod', 3, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    repo.updateStatusInOrg(v1, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v2, 'legacy', 'active');
    repo.updateStatusInOrg(v2, 'legacy', 'rolled_back');
    repo.updateStatusInOrg(v3, 'legacy', 'active');

    const preview = await app.inject({ method: 'GET', url: `/api/releases/${v3}/rollback-target` });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual({ releaseId: v3, target: { id: v2, capabilityVersion: 2, environment: 'prod', status: 'rolled_back' } });

    const rolledBack = await app.inject({ method: 'POST', url: `/api/releases/${v3}/rollback`, payload: {} });
    expect((rolledBack.json() as { reactivated: { id: string } }).reactivated.id).toBe(v2);
  });

  it('previews no rollback target when no earlier release can take over, and 404s an unknown release', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');

    const preview = await app.inject({ method: 'GET', url: `/api/releases/${v1}/rollback-target` });
    expect(preview.json()).toEqual({ releaseId: v1, target: null });

    const unknown = await app.inject({ method: 'GET', url: '/api/releases/00000000-0000-4000-8000-0000000000ff/rollback-target' });
    expect(unknown.statusCode).toBe(404);
  });

  it('rejects a rollback target from another capability or environment', async () => {
    const current = makeRelease(repo, 'cap1', 'prod', 3, 'alice');
    const otherEnv = makeRelease(repo, 'cap1', 'staging', 1, 'alice');
    repo.updateStatusInOrg(current, 'legacy', 'active');
    repo.updateStatusInOrg(otherEnv, 'legacy', 'active');
    repo.updateStatusInOrg(otherEnv, 'legacy', 'rolled_back');

    const response = await app.inject({ method: 'POST', url: `/api/releases/${current}/rollback`, payload: { toReleaseId: otherEnv } });

    expect(response.statusCode).toBe(409);
    expect(repo.findByIdInOrg(current, 'legacy')?.status).toBe('active');
    expect(repo.findByIdInOrg(otherEnv, 'legacy')?.status).toBe('rolled_back');
  });

  it('returns 404 when no previous release exists', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    const response = await app.inject({ method: 'POST', url: `/api/releases/${v1}/rollback`, payload: {} });
    expect(response.statusCode).toBe(404);
  });

  it('returns 404 when target release does not exist', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    const response = await app.inject({ method: 'POST', url: `/api/releases/${v1}/rollback`, payload: {} });
    expect(response.statusCode).toBe(404);
  });

  it('canary percent update returns updated release', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    repo.updateStatusInOrg(v1, 'legacy', 'active');
    const response = await app.inject({
      method: 'PUT',
      url: `/api/releases/${v1}/canary`,
      payload: { percent: 30 },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { canaryPercent: number };
    expect(body.canaryPercent).toBe(30);
  });

  it('rejects canary traffic updates for draft releases', async () => {
    const v1 = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const response = await app.inject({
      method: 'PUT',
      url: `/api/releases/${v1}/canary`,
      payload: { percent: 30 },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'INVALID_CANARY_STATE' } });
    expect(repo.findByIdInOrg(v1, 'legacy')?.canaryPercent).toBe(0);
  });

  it('persists environment overlays and replaces them atomically', async () => {
    const releaseId = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const first = await app.inject({
      method: 'PUT',
      url: `/api/releases/${releaseId}/overlay?environment=staging`,
      payload: { patch: { timeoutMs: 1000, model: 'fast' } },
    });
    expect(first.statusCode).toBe(200);

    const second = await app.inject({
      method: 'PUT',
      url: `/api/releases/${releaseId}/overlay?environment=staging`,
      payload: { patch: { timeoutMs: 2000 } },
    });
    expect(second.statusCode).toBe(200);

    const read = await app.inject({
      method: 'GET',
      url: `/api/releases/${releaseId}/overlay?environment=staging`,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ id: releaseId, environment: 'staging', patch: { timeoutMs: 2000 } });
  });

  it('rejects a stale compare-and-swap release transition', () => {
    const releaseId = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    repo.updateStatusInOrg(releaseId, 'legacy', 'review');

    expect(repo.updateStatusInOrgIfCurrent(releaseId, 'legacy', 'draft', 'approved')).toBeNull();
    expect(repo.findByIdInOrg(releaseId, 'legacy')?.status).toBe('review');
    expect(repo.updateStatusInOrgIfCurrent(releaseId, 'legacy', 'review', 'approved')?.status).toBe('approved');
  });

  it('rolls back the transaction when the target changes before activation', () => {
    const targetId = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const currentId = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(currentId, 'legacy', 'canary');

    expect(() => repo.rollbackAtomicallyInOrg(currentId, targetId, 'legacy')).toThrow(/rollback target changed/);
    expect(repo.findByIdInOrg(currentId, 'legacy')?.status).toBe('canary');
    expect(repo.findByIdInOrg(targetId, 'legacy')?.status).toBe('draft');
  });

  it('atomically reactivates the target and rolls back the current release', () => {
    const targetId = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const currentId = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(targetId, 'legacy', 'active');
    repo.updateStatusInOrg(currentId, 'legacy', 'canary');

    const result = repo.rollbackAtomicallyInOrg(currentId, targetId, 'legacy');

    expect(result).not.toBeNull();
    if (!result) throw new Error('rollback found no releases');
    expect(result.reactivated.id).toBe(targetId);
    expect(result.rolledBack.id).toBe(currentId);
    expect(repo.findByIdInOrg(currentId, 'legacy')?.status).toBe('rolled_back');
    expect(repo.findByIdInOrg(targetId, 'legacy')?.status).toBe('active');
  });

  it('atomically promotes a canary and retires the active peer', () => {
    const stableId = makeRelease(repo, 'cap1', 'prod', 1, 'alice');
    const canaryId = makeRelease(repo, 'cap1', 'prod', 2, 'alice');
    repo.updateStatusInOrg(stableId, 'legacy', 'active');
    repo.updateStatusInOrg(canaryId, 'legacy', 'canary');

    const result = repo.promoteCanaryAtomicallyInOrg(canaryId, 'legacy');

    expect(result?.activated).toMatchObject({ id: canaryId, status: 'active', canaryPercent: 0 });
    expect(result?.retired).toMatchObject({ id: stableId, status: 'rolled_back' });
    expect(repo.findByIdInOrg(stableId, 'legacy')?.status).toBe('rolled_back');
    expect(repo.findByIdInOrg(canaryId, 'legacy')?.status).toBe('active');
  });
});
