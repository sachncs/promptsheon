import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { ReleasePromotionChecksSchema, ReleaseSigningPayloadSchema, type OrgRole } from '@promptsheon/shared';
import { registerReleaseRoutes } from '../src/routes/release.js';
import { registerApprovalRoutes } from '../src/routes/approval.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { UserRepo } from '../src/repos/user.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { AuditChain } from '../src/audit/chain.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { ReleaseService } from '../src/application/release-service.js';
import { verifyReleaseSignature } from '../src/application/release-signing.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { MembershipRepo } from '../src/repos/org.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { accessMatrixGate } from '../src/middleware/access-gate.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest } from './helpers/manifest.js';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const CAPABILITY = '00000000-0000-4000-8000-0000000000c1';

/**
 * The release path a person walks in the console: create, send to review,
 * collect votes, evaluate and sign, then approve, start the canary and
 * activate. Every step goes through the routes, and the promotion checks the
 * console reads must agree with what the transition route enforces.
 */
describe('release promotion checks and the review → approved step', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let releases: ReleaseRepo;
  let manifests: ManifestRepo;
  let memberships: MembershipRepo;
  let signingKeys: SigningKeyRepo;
  let evaluationPassed: boolean;
  const operator = generateKeyPairSync('ed25519');
  let keyId: string;

  beforeEach(async () => {
    db = buildTestDb();
    db.pragma('foreign_keys = ON');
    const now = '2026-01-01T00:00:00Z';
    for (const org of [ORG, OTHER_ORG]) {
      db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(org, org, org, now, now);
    }
    db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws', 'ws', '', ?, ?, ?)`).run(ORG, now, now);
    db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('p', 'ws', 'p', '', ?, ?)`).run(now, now);
    db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, 'p', 'City namer', '', ?, ?)`).run(CAPABILITY, now, now);
    memberships = new MembershipRepo(db);
    const roles: Record<string, OrgRole> = { maker: 'admin', ada: 'approver', ben: 'approver', eli: 'editor' };
    for (const [user, role] of Object.entries(roles)) {
      db.prepare('INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(user, `${user}@local`, user, 'user', now, now);
      memberships.addOrgMember(ORG, user, role);
    }
    releases = new ReleaseRepo(db);
    manifests = new ManifestRepo(db);
    signingKeys = new SigningKeyRepo(db);
    keyId = signingKeys.create({
      organizationId: ORG,
      label: 'operator',
      publicKeyPem: operator.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      createdBy: 'maker',
    }).id;
    evaluationPassed = false;
    const voterRole = (organizationId: string, userId: string) => memberships.findOrgRole(organizationId, userId);
    const auditChain = new AuditChain(db);
    const releaseService = new ReleaseService(
      releases,
      manifests,
      auditChain,
      { voterRole },
      { hasPassingEvaluation: () => evaluationPassed },
      {
        hasValidSignature: (release, organizationId) => {
          const key = release.signedKeyId ? signingKeys.findByIdInOrg(release.signedKeyId, organizationId) : null;
          return Boolean(key && verifyReleaseSignature(release, key.publicKeyPem));
        },
      },
    );

    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const user = request.headers['x-test-user'];
      const org = request.headers['x-test-org'];
      if (typeof user !== 'string' || typeof org !== 'string') return;
      request.userId = user;
      // A caller from another organization is seen there as a viewer, as an outsider's own org would.
      request.orgContext = { userId: user, orgId: org, role: memberships.findOrgRole(org, user) ?? 'viewer' };
    });
    // The production access gate, so the routes answer only the roles ACCESS_MATRIX names.
    app.addHook('preHandler', accessMatrixGate({ platformOperator: () => false }));
    registerErrorHandler(app);
    registerReleaseRoutes(app, releases, {
      manifestRepo: manifests,
      auditChain,
      overlayRepo: new ReleaseOverlayRepo(db),
      releaseService,
      signingKeyRepo: signingKeys,
    });
    registerApprovalRoutes(app, { releaseRepo: releases, manifestRepo: manifests, voterRole, audit: auditChain, users: new UserRepo(db) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const as = (user: string, org = ORG) => ({ 'x-test-user': user, 'x-test-org': org });

  async function createInReview(): Promise<string> {
    const manifest = buildLeafManifest();
    const created = await app.inject({
      method: 'POST', url: '/api/releases', headers: as('maker'),
      payload: { capabilityId: CAPABILITY, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(manifest), environment: 'prod' },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;
    const review = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: as('maker'), payload: { to: 'review' } });
    expect(review.statusCode).toBe(200);
    return id;
  }

  async function checksOf(id: string, user = 'eli') {
    const response = await app.inject({ method: 'GET', url: `/api/releases/${id}/promotion-checks`, headers: as(user) });
    expect(response.statusCode).toBe(200);
    return ReleasePromotionChecksSchema.parse(response.json());
  }

  async function vote(id: string, user: string): Promise<void> {
    const response = await app.inject({ method: 'POST', url: `/api/releases/${id}/approvals`, headers: as(user), payload: { decision: 'approve' } });
    expect(response.statusCode).toBe(201);
  }

  async function signAsOperator(id: string): Promise<void> {
    const payloadResponse = await app.inject({ method: 'GET', url: `/api/releases/${id}/signing-payload`, headers: as('ada') });
    expect(payloadResponse.statusCode).toBe(200);
    const payload = ReleaseSigningPayloadSchema.parse(payloadResponse.json());
    // What an operator's own tooling does with the payload: sign the digest bytes with the private key.
    const signature = sign(null, Buffer.from(payload.digestBase64, 'base64'), operator.privateKey).toString('base64');
    const signed = await app.inject({
      method: 'POST', url: `/api/releases/${id}/sign`, headers: as('ada'),
      payload: { keyId, signature, signedAt: payload.signedAt },
    });
    expect(signed.statusCode).toBe(200);
  }

  it('reports each unmet gate, counting only approvals the gate would accept', async () => {
    const id = await createInReview();
    // The maker's own vote and an editor's vote are not approvals the gate counts.
    await vote(id, 'ada');
    manifests.upsertApproval(manifests.computeManifestHash(releases.findByIdInOrg(id, ORG)!.manifest), ORG, 'eli', 'approve');
    const checks = await checksOf(id);
    expect(checks).toMatchObject({
      releaseId: id,
      status: 'review',
      approvals: { counted: 1, required: 2, met: false, detail: 'insufficient approvers (1/2)' },
      evaluation: { required: true, met: false },
      signature: { required: true, met: false },
      blockedBy: 'insufficient approvers (1/2)',
    });
  });

  it('blocks the move to approved with exactly the refusal the checks report', async () => {
    const id = await createInReview();
    await vote(id, 'ada');
    await vote(id, 'ben');
    const checks = await checksOf(id);
    expect(checks.approvals).toMatchObject({ counted: 2, met: true, detail: null });
    expect(checks.blockedBy).toBe('a passing evaluation run is required before release promotion');
    const refused = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: as('ada'), payload: { to: 'approved' } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: { code: 'APPROVAL_REQUIRED', message: checks.blockedBy } });
    evaluationPassed = true;
    expect((await checksOf(id)).blockedBy).toBe('a valid operator signature is required before release promotion');
  });

  it('lets a release with every gate met be approved, canaried and activated through the routes', async () => {
    const id = await createInReview();
    await vote(id, 'ada');
    await vote(id, 'ben');
    evaluationPassed = true;
    await signAsOperator(id);
    const checks = await checksOf(id);
    expect(checks).toMatchObject({ approvals: { met: true }, evaluation: { met: true }, signature: { met: true }, blockedBy: null });
    for (const to of ['approved', 'canary', 'active'] as const) {
      const moved = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: as('ada'), payload: { to } });
      expect(moved.statusCode).toBe(200);
      expect((moved.json() as { status: string }).status).toBe(to);
    }
    expect((await checksOf(id)).status).toBe('active');
  });

  it('still refuses the maker’s own approval once checks look otherwise complete', async () => {
    const id = await createInReview();
    await vote(id, 'ada');
    await vote(id, 'ben');
    manifests.upsertApproval(manifests.computeManifestHash(releases.findByIdInOrg(id, ORG)!.manifest), ORG, 'maker', 'approve');
    evaluationPassed = true;
    await signAsOperator(id);
    const checks = await checksOf(id);
    expect(checks.approvals).toMatchObject({ counted: 2, met: false, detail: 'creator cannot approve their own release (maker-checker)' });
    const refused = await app.inject({ method: 'POST', url: `/api/releases/${id}/transition`, headers: as('ada'), payload: { to: 'approved' } });
    expect(refused.statusCode).toBe(409);
  });

  it('serves the exact bytes the sign route verifies, for a given signing time', async () => {
    const id = await createInReview();
    const signedAt = '2026-12-14T10:11:12.345Z';
    const response = await app.inject({ method: 'GET', url: `/api/releases/${id}/signing-payload?signedAt=${encodeURIComponent(signedAt)}`, headers: as('eli') });
    expect(response.statusCode).toBe(200);
    const payload = ReleaseSigningPayloadSchema.parse(response.json());
    const release = releases.findByIdInOrg(id, ORG)!;
    expect(payload.signedAt).toBe(signedAt);
    expect(payload.message).toBe(`${id}\u001f${payload.manifestHash}\u001f${signedAt}`);
    expect(payload.digestHex).toBe(createHash('sha256').update(payload.message).digest('hex'));
    expect(Buffer.from(payload.digestBase64, 'base64').toString('hex')).toBe(payload.digestHex);
    // A signature over the digest at that time is accepted; the same signature at another time is not.
    const signature = sign(null, Buffer.from(payload.digestHex, 'hex'), operator.privateKey).toString('base64');
    const wrongTime = await app.inject({ method: 'POST', url: `/api/releases/${id}/sign`, headers: as('ada'), payload: { keyId, signature, signedAt: '2026-12-14T10:11:00.000Z' } });
    expect(wrongTime.statusCode).toBe(422);
    const accepted = await app.inject({ method: 'POST', url: `/api/releases/${id}/sign`, headers: as('ada'), payload: { keyId, signature, signedAt } });
    expect(accepted.statusCode).toBe(200);
    expect(verifyReleaseSignature(releases.findByIdInOrg(id, ORG)!, signingKeys.findByIdInOrg(keyId, ORG)!.publicKeyPem)).toBe(true);
    expect(release.manifest).toBe(releases.findByIdInOrg(id, ORG)!.manifest);
  });

  it('rejects a signing time that is not an ISO timestamp', async () => {
    const id = await createInReview();
    const response = await app.inject({ method: 'GET', url: `/api/releases/${id}/signing-payload?signedAt=yesterday`, headers: as('eli') });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
  });

  it("answers 404 for another organization's release on both reads", async () => {
    const id = await createInReview();
    for (const path of ['promotion-checks', 'signing-payload']) {
      const response = await app.inject({ method: 'GET', url: `/api/releases/${id}/${path}`, headers: as('eli', OTHER_ORG) });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    }
  });
});
