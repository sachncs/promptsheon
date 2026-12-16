import { describe, it, expect, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';
import { registerApprovalRoutes } from '../src/routes/approval.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { UserRepo } from '../src/repos/user.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { AuditChain } from '../src/audit/chain.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { testOrgContext } from './helpers/org-context.js';
import type { OrgRole } from '@promptsheon/shared';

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

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const PROJECT_ID = '00000000-0000-4000-8000-000000000002';
const CAP_ID = '00000000-0000-4000-8000-000000000003';
const VERSION_ID = '00000000-0000-4000-8000-000000000004';
const CREATOR = 'creator-user';
const VOTER = 'voter-user';

function seedRepoRelease(db: Database.Database, releaseRepo: ReleaseRepo, manifestRepo: ManifestRepo): string {
  const workspaceId = '00000000-0000-4000-8000-00000000a001';
  db.prepare(
    `INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'O', 'o', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(ORG_ID);
  db.prepare(
    `INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at)
     VALUES (?, ?, 'W', 'O', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(workspaceId, ORG_ID);
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
     VALUES (?, ?, 'P', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(PROJECT_ID, workspaceId);
  db.prepare(
    `INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
     VALUES (?, ?, 'C', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run(CAP_ID, PROJECT_ID);
  db.prepare(
    `INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_at, created_by)
     VALUES (?, ?, 1, '{"nodes":[],"edges":[]}', '', CURRENT_TIMESTAMP, 'creator')`,
  ).run(VERSION_ID, CAP_ID);

  const releaseId = '00000000-0000-4000-8000-000000000b01';
  const manifest = '{"nodes":[],"edges":[]}';
  releaseRepo.create({
    capabilityId: CAP_ID,
    capabilityVersion: 1,
    capabilityVersionId: VERSION_ID,
    manifest,
    environment: 'dev',
    createdBy: CREATOR,
    canaryPercent: 0,
  });
  const stored = db.prepare('SELECT id FROM releases LIMIT 1').get() as { id: string };
  manifestRepo.registerFromRaw({
    organizationId: ORG_ID,
    capabilityId: CAP_ID,
    version: 1,
    manifestHash: releaseRepo.computeManifestHash(manifest),
    manifestJson: manifest,
    createdBy: CREATOR,
  });
  return stored.id;
}

describe('approval route reconciliation', () => {
  let app: FastifyInstance;
  let releaseRepo: ReleaseRepo;
  let manifestRepo: ManifestRepo;
  let db: Database.Database;
  let releaseId: string;
  /** Each voter's current organization role, as the membership lookup would answer it. */
  let roles: Map<string, OrgRole>;

  beforeEach(async () => {
    roles = new Map<string, OrgRole>([[VOTER, 'approver']]);
    db = openDb();
    releaseRepo = new ReleaseRepo(db);
    manifestRepo = new ManifestRepo(db);
    releaseId = seedRepoRelease(db, releaseRepo, manifestRepo);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = VOTER;
      request.orgContext = testOrgContext(ORG_ID, 'viewer', VOTER);
      done();
    });
    registerApprovalRoutes(app, { releaseRepo, manifestRepo, voterRole: (_organizationId, userId) => roles.get(userId) ?? null, audit: new AuditChain(db), users: new UserRepo(db) });
    await app.ready();
  });

  it('GET /api/approvals?releaseId returns the row after a vote', async () => {
    await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'approve', comment: 'first' },
    });
    const r = await app.inject({ method: 'GET', url: `/api/approvals?releaseId=${releaseId}` });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { releaseId: string };
    expect(body.releaseId).toBe(releaseId);
  });

  it('GET /api/approvals?releaseId=<id> returns empty when no row exists', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/approvals?releaseId=nope' });
    expect(r.statusCode).toBe(200);
    const body = r.json() as { releaseId: string; approvals: unknown[] };
    expect(body.releaseId).toBe('nope');
    expect(body.approvals).toEqual([]);
  });

  it('GET /api/approvals without releaseId returns a validation error', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/approvals' });
    expect(r.statusCode).toBe(422);
  });

  it('GET /api/approvals/pending lists review releases with canonical approvals', async () => {
    db.prepare("UPDATE releases SET status = 'review' WHERE id = ?").run(releaseId);
    await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'approve' },
    });
    const r = await app.inject({ method: 'GET', url: '/api/approvals/pending' });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { approvals: Array<{ releaseId: string }> }).approvals[0]?.releaseId).toBe(releaseId);
  });

  it('POST /api/releases/:releaseId/approvals records a vote', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'approve', comment: 'lgtm' },
    });
    expect(r.statusCode).toBe(201);
    const body = r.json() as { decision: string; distinctApprovers: number };
    expect(body.decision).toBe('approve');
    expect(body.distinctApprovers).toBe(1);
  });

  it("reports only approvers the release gate would count: a voter who is no longer an approver is left out", async () => {
    roles.set(VOTER, 'editor');
    const voted = await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'approve' },
    });
    expect(voted.statusCode).toBe(201);
    expect((voted.json() as { distinctApprovers: number }).distinctApprovers).toBe(0);
    const read = await app.inject({ method: 'GET', url: `/api/approvals?releaseId=${releaseId}` });
    expect(read.json()).toMatchObject({ distinctApprovers: 0, approvals: [{ userId: VOTER, vote: 'approve' }] });

    roles.set(VOTER, 'admin');
    const promoted = await app.inject({ method: 'GET', url: `/api/approvals?releaseId=${releaseId}` });
    expect((promoted.json() as { distinctApprovers: number }).distinctApprovers).toBe(1);
  });

  it('names each voter and writes each release vote to the release audit log', async () => {
    db.prepare("INSERT INTO users (id, email, name, org_id, created_at, updated_at) VALUES (?, 'vera@example.test', 'Vera Voter', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
      .run(VOTER, ORG_ID);
    const voted = await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'reject', comment: 'needs work' },
    });
    expect(voted.statusCode).toBe(201);
    expect(voted.json()).toMatchObject({ approvals: [{ userId: VOTER, vote: 'reject', voterName: 'Vera Voter' }] });

    const read = await app.inject({ method: 'GET', url: `/api/approvals?releaseId=${releaseId}` });
    expect(read.json()).toMatchObject({ approvals: [{ userId: VOTER, voterName: 'Vera Voter' }] });

    const entries = new AuditChain(db).recentPageForOrganization(ORG_ID, { resource: 'release', resourceId: releaseId, limit: 10, offset: 0 });
    expect(entries.map((entry) => [entry.action, entry.userId])).toEqual([['release.vote.reject', VOTER]]);
    expect(JSON.parse(entries[0]!.details)).toMatchObject({ releaseId, decision: 'reject', comment: 'needs work' });
  });

  it('leaves voterName null for a voter who is not a member of the organization', async () => {
    await app.inject({ method: 'POST', url: `/api/releases/${releaseId}/approvals`, payload: { decision: 'approve' } });
    const read = await app.inject({ method: 'GET', url: `/api/approvals?releaseId=${releaseId}` });
    expect(read.json()).toMatchObject({ approvals: [{ userId: VOTER, voterName: null }] });
  });

  it('POST /api/releases/:unknown/approvals 404', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/releases/00000000-0000-4000-8000-deadbeef/approvals',
      payload: { decision: 'approve' },
    });
    expect(r.statusCode).toBe(404);
  });

  it('POST /api/releases/:releaseId/approvals rejects invalid decision', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/releases/${releaseId}/approvals`,
      payload: { decision: 'maybe' },
    });
    expect(r.statusCode).toBe(422);
  });

});
