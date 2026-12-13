import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { generateKeyPairSync, sign } from 'node:crypto';
import { RepositoryService } from '../src/application/repository-service.js';
import { CommitRepo } from '../src/repos/commit.js';
import { RepoRepo } from '../src/repos/repo.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { registerSigningRoutes, signedMessage } from '../src/routes/signing.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const NOW = '2026-01-01T00:00:00Z';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const AUTHOR = 'u-author';

/**
 * Commit signing and verification answer only for commits in the caller's
 * organization: another organization's commit reads exactly like an oid that
 * does not exist, so a member cannot learn whether it exists or is signed.
 */
describe('commit signing routes are scoped to the caller organization', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let commits: CommitRepo;
  let keys: SigningKeyRepo;
  let callerOrg: string | null;

  function seedOrg(orgId: string): string {
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(orgId, orgId, orgId, NOW, NOW);
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, ?, '', ?, ?, ?)").run(`ws-${orgId}`, orgId, orgId, NOW, NOW);
    db.prepare(
      `INSERT INTO repositories (id, workspace_id, name, slug, description, default_branch, visibility, min_approvers, require_signed_releases, created_at, updated_at)
       VALUES (?, ?, 'r', 'r', '', 'main', 'private', 1, 0, ?, ?)`,
    ).run(`repo-${orgId}`, `ws-${orgId}`, NOW, NOW);
    return `repo-${orgId}`;
  }

  /** A commit in `orgId`'s repository, signed by a key of that organization over the payload verify re-derives. */
  function signedCommit(orgId: string, message: string): string {
    const commit = commits.create({ repositoryId: `repo-${orgId}`, ref: 'main', treeOid: 't', parents: [], authorId: AUTHOR, message });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = keys.create({ organizationId: orgId, label: `${orgId} key`, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), createdBy: AUTHOR });
    const signature = sign(null, signedMessage({ commitOid: commit.oid, ref: 'main', approverId: AUTHOR, timestamp: NOW }), privateKey).toString('base64');
    commits.attachSignature(commit.oid, signature, key.id, NOW);
    return commit.oid;
  }

  function unsignedCommit(orgId: string, message: string): string {
    return commits.create({ repositoryId: `repo-${orgId}`, ref: 'main', treeOid: 't', parents: [], authorId: AUTHOR, message }).oid;
  }

  beforeEach(async () => {
    db = buildTestDb();
    db.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, 'author@local', 'Author', 'editor', ?, ?)").run(AUTHOR, NOW, NOW);
    seedOrg(ORG_A);
    seedOrg(ORG_B);
    commits = new CommitRepo(db);
    keys = new SigningKeyRepo(db);
    callerOrg = ORG_A;
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      if (callerOrg) {
        const asUser = request.headers['x-test-user'];
        request.userId = typeof asUser === 'string' ? asUser : AUTHOR;
        request.orgContext = testOrgContext(callerOrg, 'approver', AUTHOR);
      }
      done();
    });
    registerSigningRoutes(app, {
      repositoryService: new RepositoryService(new RepoRepo(db)),
      commitRepo: commits,
      signingKeyRepo: keys,
      adminOnly: () => false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const verifyCommit = (oid: string) => app.inject({ method: 'GET', url: `/api/commits/${oid}/verify` });
  const signCommit = (oid: string) => app.inject({ method: 'POST', url: `/api/commits/${oid}/sign`, payload: { keyId: 'no-such-key', signature: 'c2ln', signedAt: NOW } });

  it("verifies the caller's own signed commit", async () => {
    const response = await verifyCommit(signedCommit(ORG_A, 'own'));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ valid: true, reason: null });
  });

  it("answers another organization's commit exactly like an unknown oid on verify", async () => {
    const unknown = await verifyCommit('0'.repeat(64));
    expect(unknown.statusCode).toBe(404);
    for (const oid of [signedCommit(ORG_B, 'theirs signed'), unsignedCommit(ORG_B, 'theirs unsigned')]) {
      const foreign = await verifyCommit(oid);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual(unknown.json());
    }
  });

  it("answers another organization's commit exactly like an unknown oid on sign, before the key is looked up", async () => {
    const unknown = await signCommit('0'.repeat(64));
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'commit not found' } });
    const foreign = await signCommit(unsignedCommit(ORG_B, 'theirs'));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual(unknown.json());
    // Within the caller's own organization the commit resolves and the unknown key is what is reported.
    const own = await signCommit(unsignedCommit(ORG_A, 'own'));
    expect(own.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'signing key not found' } });
  });

  it('verifies a signature attached through the sign route, whoever signs it', async () => {
    const oid = unsignedCommit(ORG_A, 'to sign');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = keys.create({ organizationId: ORG_A, label: 'release key', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), createdBy: AUTHOR });
    const signedAt = '2026-02-03T04:05:06.789Z';
    // The operator signs what verify re-derives: the commit's own ref and author, and their timestamp.
    const signature = sign(null, signedMessage({ commitOid: oid, ref: 'main', approverId: AUTHOR, timestamp: signedAt }), privateKey).toString('base64');
    const signer = 'u-release-manager';
    const signed = await app.inject({
      method: 'POST',
      url: `/api/commits/${oid}/sign`,
      headers: { 'x-test-user': signer },
      payload: { keyId: key.id, signature, signedAt },
    });
    expect(signed.statusCode).toBe(200);
    expect(signed.json()).toMatchObject({ signedKeyId: key.id, signedAt });
    const verified = await verifyCommit(oid);
    expect(verified.json()).toMatchObject({ valid: true, reason: null, keyId: key.id, signedAt });
  });

  it('refuses a signature over a different timestamp than the one sent', async () => {
    const oid = unsignedCommit(ORG_A, 'mismatch');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = keys.create({ organizationId: ORG_A, label: 'k', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), createdBy: AUTHOR });
    const signature = sign(null, signedMessage({ commitOid: oid, ref: 'main', approverId: AUTHOR, timestamp: NOW }), privateKey).toString('base64');
    const res = await app.inject({ method: 'POST', url: `/api/commits/${oid}/sign`, payload: { keyId: key.id, signature, signedAt: '2026-01-01T00:00:01Z' } });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe('BAD_SIGNATURE');
    expect(commits.findByOid(oid)?.signature).toBeNull();
  });

  it('shows no commit to a caller without an organization', async () => {
    const oid = signedCommit(ORG_A, 'own');
    callerOrg = null;
    expect((await verifyCommit(oid)).statusCode).toBe(404);
    expect((await signCommit(oid)).statusCode).toBe(404);
  });
});
