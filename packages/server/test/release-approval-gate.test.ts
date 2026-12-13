import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerReleaseRoutes, approvalGate } from '../src/routes/release.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { AuditChain } from '../src/audit/chain.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { ReleaseService } from '../src/application/release-service.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { storeManifest } from './helpers/manifest.js';
import { computeManifestHashFromJson } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import type { OrgRole } from '@promptsheon/shared';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f ?? 'unknown', up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

describe('approvalGate (pure logic)', () => {
  const approverRole = (): OrgRole => 'approver';
  function makeMockRepo(approverIds: string[]): any {
    return {
      computeManifestHash: (_: string) => 'h',
      findApprovals: (_: string, organizationId: string) => (organizationId === 'org-1' ? approverIds : []).map((userId) => ({ userId, vote: 'approve', comment: '', createdAt: '' })),
    };
  }

  it('allows when 2+ distinct approvers (different from creator)', () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(['bob', 'carol']), 'org-1', approverRole);
    expect(result).toBeNull();
  });

  it('blocks when creator is approver (maker-checker)', () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(['alice', 'bob']), 'org-1', approverRole);
    expect(result).toContain('maker-checker');
  });

  it('blocks when fewer than 2 approvers', () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(['bob']), 'org-1', approverRole);
    expect(result).toContain('insufficient');
  });

  it("does not count another organization's votes on identical content", () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(['bob', 'carol']), 'org-2', approverRole);
    expect(result).toContain('insufficient');
  });

  it('blocks a release whose creator is unknown', () => {
    const result = approvalGate({ createdBy: '', manifest: '{}' }, makeMockRepo(['bob', 'carol']), 'org-1', approverRole);
    expect(result).toContain('no recorded creator');
  });

  it('blocks when no approvers', () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo([]), 'org-1', approverRole);
    expect(result).toContain('insufficient');
  });

  it('counts only votes from members who currently hold approver or admin', () => {
    const roles: Record<string, OrgRole> = { bob: 'approver', carol: 'admin', dave: 'editor', erin: 'viewer' };
    const roleOf = (organizationId: string, userId: string): OrgRole | null => (organizationId === 'org-1' ? roles[userId] ?? null : null);
    const gate = (voters: string[]) => approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(voters), 'org-1', roleOf);
    expect(gate(['bob', 'carol'])).toBeNull();
    // An editor's or viewer's vote (e.g. cast before voting was restricted) is not an approval.
    expect(gate(['bob', 'dave'])).toContain('insufficient approvers (1/2)');
    expect(gate(['bob', 'erin'])).toContain('insufficient approvers (1/2)');
    // A voter who has left the organization no longer counts.
    expect(gate(['bob', 'frank'])).toContain('insufficient approvers (1/2)');
  });

  it("still blocks a creator's own vote whatever the creator's role", () => {
    const result = approvalGate({ createdBy: 'alice', manifest: '{}' }, makeMockRepo(['alice', 'bob', 'carol']), 'org-1', (_org, userId) => (userId === 'alice' ? 'editor' : 'approver'));
    expect(result).toContain('maker-checker');
  });
});

describe('POST /api/releases/:id/transition (approval gate)', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('better-sqlite3')>;
  let releaseRepo: ReleaseRepo;
  let manifestRepo: ManifestRepo;
  let memberships: MembershipRepo;

  beforeEach(async () => {
    const Database = (await import('better-sqlite3')).default;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'ws', '', 'legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj1', 'ws1', 'p', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap1', 'proj1', 'c', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('system', 'system@local', 'System', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at) VALUES ('alice', 'alice@local', 'Alice', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at) VALUES ('bob', 'bob@local', 'Bob', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at) VALUES ('carol', 'carol@local', 'Carol', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    db.prepare(`INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('legacy', 'Legacy', 'legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    memberships = new MembershipRepo(db);
    for (const user of ['alice', 'bob', 'carol']) setRole(user, 'approver');
    releaseRepo = new ReleaseRepo(db);
    manifestRepo = new ManifestRepo(db);

    app = Fastify({ logger: false });
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('${CAPABILITY_UUID}', 'proj1', 'c2', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
    app.addHook('onRequest', async (request) => {
      request.agentOrgId = 'legacy';
      const user = request.headers['x-test-user'];
      if (typeof user === 'string') request.userId = user;
    });
    registerErrorHandler(app);
    await app.register(async (instance) => {
      await registerReleaseRoutes(instance, releaseRepo, {
        manifestRepo,
        auditChain: new AuditChain(db),
        overlayRepo: new ReleaseOverlayRepo(db),
        releaseService: new ReleaseService(releaseRepo, manifestRepo, new AuditChain(db), {
          voterRole: (organizationId, userId) => memberships.findOrgRole(organizationId, userId),
        }),
        signingKeyRepo: new SigningKeyRepo(db),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const CAPABILITY_UUID = '00000000-0000-4000-8000-0000000000c2';

  /** Sets `userId`'s role in the test organization, or takes them out of it when `role` is null. */
  function setRole(userId: string, role: OrgRole | null): void {
    memberships.removeOrgMember('legacy', userId);
    if (role) memberships.addOrgMember('legacy', userId, role);
  }

  function testManifest() {
    return {
      id: 'm1', version: 1,
      prompt: { systemPrompt: 'x', userTemplate: '{{input}}' },
      model: { provider: 'openai', modelId: 'gpt-4', temperature: 0.7, maxTokens: 100 },
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 1000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
      context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
      memory: { enabled: false, type: 'stateless' as const },
      guardrails: { pre: [], post: [] },
      tools: [], mcpServers: [],
      evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
      nodes: [], edges: [],
      metadata: { capabilityId: 'cap1' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
  }

  function seedApprovedRelease(creator: string, approvers: string[]): string {
    const manifest = testManifest();
    const manifestHash = storeManifest(manifestRepo, manifest, 'legacy', { goal: 'g', createdBy: creator });
    for (const approver of approvers) {
      manifestRepo.upsertApproval(manifestHash, 'legacy', approver, 'approve');
    }
    const release = releaseRepo.create({
      capabilityId: 'cap1', capabilityVersion: 1, capabilityVersionId: null,
      manifest: JSON.stringify(manifest), environment: 'prod', createdBy: creator, canaryPercent: 0,
    });
    releaseRepo.updateStatusInOrg(release.id, 'legacy', 'canary');
    return release.id;
  }

  it('returns 409 when no approvers', async () => {
    const id = seedApprovedRelease('alice', []);
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
  });

  it('returns 409 when creator is approver (maker-checker)', async () => {
    const id = seedApprovedRelease('alice', ['alice', 'bob']);
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
  });

  it('returns 409 when only 1 approver', async () => {
    const id = seedApprovedRelease('alice', ['bob']);
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
  });

  it('returns 200 when 2+ distinct approvers (different from creator)', async () => {
    const id = seedApprovedRelease('alice', ['bob', 'carol']);
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, payload: { to: 'active' } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string };
    expect(body.status).toBe('active');
  });

  /** Creates a release as `creator` through the route and returns its id and manifest hash. */
  async function createReleaseAs(creator: string): Promise<{ id: string; createdBy: string; manifestHash: string }> {
    const manifest = JSON.stringify(testManifest());
    const response = await app.inject({
      method: 'POST', url: '/api/releases', headers: { 'x-test-user': creator },
      payload: { capabilityId: CAPABILITY_UUID, capabilityVersion: 1, capabilityVersionId: null, manifest, environment: 'prod' },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { id: string; createdBy: string };
    return { ...body, manifestHash: computeManifestHashFromJson(manifest) };
  }

  it('records the authenticated caller as the creator, so their own approval blocks activation', async () => {
    const release = await createReleaseAs('alice');
    expect(release.createdBy).toBe('alice');
    manifestRepo.upsertApproval(release.manifestHash, 'legacy', 'alice', 'approve');
    manifestRepo.upsertApproval(release.manifestHash, 'legacy', 'bob', 'approve');
    releaseRepo.updateStatusInOrg(release.id, 'legacy', 'canary');
    const response = await app.inject({ method: 'POST', url: `/api/releases/${release.id}/transition`, headers: { 'x-test-user': 'bob' }, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain('creator cannot approve their own release');
  });

  it('rejects a release body that names its creator and stores nothing', async () => {
    const response = await app.inject({
      method: 'POST', url: '/api/releases', headers: { 'x-test-user': 'alice' },
      payload: { capabilityId: CAPABILITY_UUID, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(testManifest()), environment: 'prod', createdBy: 'carol' },
    });
    expect(response.statusCode).toBe(422);
    expect(db.prepare('SELECT COUNT(*) AS n FROM releases WHERE capability_id = ?').get(CAPABILITY_UUID)).toEqual({ n: 0 });
  });

  it('judges a legacy release with no recorded creator by the actor of its creation transition', async () => {
    const id = seedApprovedRelease('', ['alice', 'bob']);
    releaseRepo.appendTransition({ id: 'creation', releaseId: id, fromStatus: null, toStatus: 'draft', actorId: 'alice', reason: 'release created', createdAt: '2026-01-01T00:00:00Z' });
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: { 'x-test-user': 'bob' }, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain('creator cannot approve their own release');
  });

  it('activates a legacy release once two people other than its creation actor approve', async () => {
    const id = seedApprovedRelease('', ['bob', 'carol']);
    releaseRepo.appendTransition({ id: 'creation', releaseId: id, fromStatus: null, toStatus: 'draft', actorId: 'alice', reason: 'release created', createdAt: '2026-01-01T00:00:00Z' });
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: { 'x-test-user': 'bob' }, payload: { to: 'active' } });
    expect(response.statusCode).toBe(200);
  });

  it('refuses to activate a legacy release whose creator is recorded nowhere', async () => {
    const id = seedApprovedRelease('', ['bob', 'carol']);
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: { 'x-test-user': 'bob' }, payload: { to: 'active' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toContain('no recorded creator');
  });

  const activate = (id: string) => app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: { 'x-test-user': 'bob' }, payload: { to: 'active' } });

  it('does not count an approve vote stored for a member who holds only the editor role', async () => {
    // Stands for a vote cast by an editor before the vote route was restricted to approvers.
    setRole('carol', 'editor');
    const id = seedApprovedRelease('alice', ['bob', 'carol']);
    const refused = await activate(id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('insufficient approvers (1/2)');
    setRole('carol', 'approver');
    expect((await activate(id)).statusCode).toBe(200);
  });

  it("stops counting a voter's approval once they leave the organization", async () => {
    const id = seedApprovedRelease('alice', ['bob', 'carol']);
    setRole('carol', null);
    const refused = await activate(id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain('insufficient approvers (1/2)');
  });

  it('returns 404 for unknown release', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/releases/00000000-0000-4000-8000-000000000000/transition', payload: { to: 'active' } });
    expect(response.statusCode).toBe(404);
  });
});
