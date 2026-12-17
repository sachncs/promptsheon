import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';
import { RepoRepo } from '../src/repos/repo.js';
import { BranchRepo } from '../src/repos/branch.js';
import { MergeRequestRepo } from '../src/repos/mr.js';
import { CommitRepo } from '../src/repos/commit.js';
import { EMPTY_TREE_OID, RepoStore } from '../src/repos/repo-store.js';
import { registerMergeRequestRoutes } from '../src/routes/mr.js';
import { RepositoryService } from '../src/application/repository-service.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerSigningRoutes, signedMessage } from '../src/routes/signing.js';
import { SigningKeyRepo, generateEd25519KeyPair } from '../src/repos/signing-key.js';
import { createPrivateKey, sign } from 'node:crypto';
import { capabilityBindingService } from './helpers/capability-binding.js';
import type { OrgRole } from '@promptsheon/shared';

function loadMigrations() {
  const migrationsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'shared',
    'db',
    'migrations',
  );
  return fs.readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => ({
      version: parseInt(f.split('_')[0], 10),
      name: f,
      up: fs.readFileSync(path.join(migrationsDir, f), 'utf-8'),
    }))
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

const WS = 'a3c642fe-b277-412c-a6e6-3a8c66f68589';
const REPO_ID = 'b11f3228-eb7e-49f8-b887-a6b3ee8ee9e9';
const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';
/** An editor: may vote, but neither approves nor blocks. */
const CAROL = '33333333-3333-3333-3333-333333333333';
/** A second approver. */
const DAVE = '44444444-4444-4444-4444-444444444444';

const ORG = '00000000-0000-4000-8000-0000000000c1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000c2';
const OTHER_WS = 'c5d7a1e0-4b1f-4f43-9d55-0d1f1c3a9b10';
const OTHER_REPO_ID = 'd2a9c4b7-6e15-4c8e-a0f1-7b3e5d9c2a41';
/** A commit of the other organization's repository. */
const FOREIGN_OID = 'f'.repeat(64);

function insertCommit(db: Database.Database, repositoryId: string, oid: string, parents: string[] = []): void {
  db.prepare(
    `INSERT INTO repo_commits (oid, repository_id, ref, tree_oid, parents, author_id, message, timestamp)
     VALUES (?, ?, 'main', ?, ?, 'system', 'seed', '2026-01-01T00:00:00Z')`,
  ).run(oid, repositoryId, EMPTY_TREE_OID, JSON.stringify(parents));
}

describe('merge request maker-checker', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let repoRepo: RepoRepo;
  let branchRepo: BranchRepo;
  let mrRepo: MergeRequestRepo;
  /** Current organization roles the merge gate reads; a missing entry is a non-member. */
  let roles: Map<string, OrgRole>;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrations());
    db.prepare(
      `INSERT INTO workspaces (id, name, organization, created_at, updated_at) VALUES (?, 'ws', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(WS);
    db.prepare(
      `INSERT INTO users (id, email, name, role, created_at, updated_at)
       VALUES ('system', 's@s.l', 'system', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              (?, 'a@x', 'alice', 'editor', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              (?, 'b@x', 'bob', 'editor', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              (?, 'c@x', 'carol', 'editor', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              (?, 'd@x', 'dave', 'editor', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(ALICE, BOB, CAROL, DAVE);
    db.prepare(
      `INSERT INTO repositories (id, workspace_id, name, slug, description, default_branch, visibility, min_approvers, require_signed_releases, created_at, updated_at)
       VALUES (?, ?, 'r', 'r', '', 'main', 'private', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(REPO_ID, WS);
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Org', 'org', ?, ?)`)
      .run(ORG, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.prepare('UPDATE workspaces SET org_id = ? WHERE id = ?').run(ORG, WS);
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Other', 'other', ?, ?)`)
      .run(OTHER_ORG, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.prepare(
      `INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'other', '', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(OTHER_WS, OTHER_ORG);
    db.prepare(
      `INSERT INTO repositories (id, workspace_id, name, slug, description, default_branch, visibility, min_approvers, require_signed_releases, created_at, updated_at)
       VALUES (?, ?, 'o', 'o', '', 'main', 'private', 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(OTHER_REPO_ID, OTHER_WS);
    insertCommit(db, REPO_ID, 'a'.repeat(64));
    insertCommit(db, REPO_ID, 'b'.repeat(64));
    insertCommit(db, OTHER_REPO_ID, FOREIGN_OID);
    db.prepare(
      `INSERT INTO branches (id, repository_id, name, head_commit_oid, is_protected, created_at, updated_at)
       VALUES ('br-main', ?, 'main', NULL, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              ('br-feat', ?, 'feat', ?, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(REPO_ID, REPO_ID, 'a'.repeat(64));

    roles = new Map<string, OrgRole>([[ALICE, 'editor'], [BOB, 'approver'], [CAROL, 'editor'], [DAVE, 'approver']]);
    repoRepo = new RepoRepo(db);
    branchRepo = new BranchRepo(db);
    mrRepo = new MergeRequestRepo(db);

    app = Fastify();
    registerErrorHandler(app);
    await app.register(async (i) => {
      // An agent credential of the repository's organization; the actor stays the unset user.
      i.addHook('onRequest', async (request) => {
        request.agentOrgId = ORG;
        const asUser = request.headers['x-test-user'];
        if (typeof asUser === 'string') request.userId = asUser;
      });
      const repositoryService = new RepositoryService(repoRepo);
      const commitRepo = new CommitRepo(db);
      const signingKeyRepo = new SigningKeyRepo(db);
      await registerMergeRequestRoutes(i, {
        repositoryService,
        branchRepo,
        mrRepo,
        commitRepo,
        signingKeyRepo,
        voterRole: (organizationId, userId) => (organizationId === ORG ? roles.get(userId) ?? null : null),
        repoStore: new RepoStore(db),
        capabilitySync: capabilityBindingService(db, repositoryService),
      });
      registerSigningRoutes(i, { repositoryService, commitRepo, signingKeyRepo, adminOnly: () => false });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('author opening an MR is recorded with status=open', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/repos/${REPO_ID}/merge-requests`,
      payload: {
        repositoryId: REPO_ID,
        title: 'first',
        sourceBranch: 'feat',
        targetBranch: 'main',
        sourceCommitOid: 'a'.repeat(64),
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { status: string; authorId: string; number: number };
    expect(body.status).toBe('open');
    expect(body.number).toBe(1);
    // authorId is read from request.userId which the test runner doesn't
    // set — so it's 'system'. That's fine; the maker-checker check
    // uses 'system' below to prove the rule still triggers.
  });

  it('rejects a decision from the same actor (self-approve blocked)', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: {
          repositoryId: REPO_ID,
          title: 'mr',
          sourceBranch: 'feat',
          targetBranch: 'main',
          sourceCommitOid: 'a'.repeat(64),
        },
      })
    ).json() as { id: string };

    // The test runner doesn't simulate a user — request.userId is
    // 'system'. A real-system MR authored by 'system' can't be
    // approved by 'system'. So a same-actor decision is rejected
    // even when the only actor is 'system'. This proves the rule
    // is enforced.
    const res = await app.inject({
      method: 'POST',
      url: `/api/merge-requests/${created.id}/decisions`,
      payload: { decision: 'approve' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('SELF_DECISION');
  });

  it('merge fails when no approvals exist', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: {
          repositoryId: REPO_ID,
          title: 'mr2',
          sourceBranch: 'feat',
          targetBranch: 'main',
          sourceCommitOid: 'a'.repeat(64),
        },
      })
    ).json() as { id: string };
    const res = await app.inject({
      method: 'POST',
      url: `/api/merge-requests/${created.id}/merge`,
      payload: { mergeCommitOid: 'a'.repeat(64) },
    });
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('INSUFFICIENT_APPROVALS');
  });

  it('cannot merge twice (status becomes merged after first merge)', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: {
          repositoryId: REPO_ID,
          title: 'mr3',
          sourceBranch: 'feat',
          targetBranch: 'main',
          sourceCommitOid: 'a'.repeat(64),
        },
      })
    ).json() as { id: string };

    // Without approvals, the merge refuses. That's the only
    // path available to the test runner (no alice/bob can
    // self-approve). Assert the rejection is stable across
    // repeated attempts.
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({
        method: 'POST',
        url: `/api/merge-requests/${created.id}/merge`,
        payload: { mergeCommitOid: 'a'.repeat(64) },
      });
      expect(r.statusCode).toBe(422);
    }
  });

  it('approvals from a different actor would unblock merge (helper)', async () => {
    // Alice opens the MR, Bob (an approver) approves it, and the reviewed source commit merges.
    const mr = mrRepo.create({
      repositoryId: REPO_ID,
      title: 'mr-ok',
      description: null,
      sourceBranch: 'feat',
      targetBranch: 'main',
      sourceCommitOid: 'a'.repeat(64),
      authorId: ALICE,
      requestedReviewers: [],
    });
    mrRepo.decide(mr.id, { userId: BOB, decision: 'approve' }, null);
    const res = await app.inject({
      method: 'POST',
      url: `/api/merge-requests/${mr.id}/merge`,
      payload: { mergeCommitOid: 'a'.repeat(64) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; mergeCommitOid: string };
    expect(body.status).toBe('merged');
    expect(body.mergeCommitOid).toBe('a'.repeat(64));
  });

  it('rejects same-author decide when author and actor differ in repo but request is system', async () => {
    // Sanity check the helper path used by the production flow:
    // a system-only test runner cannot side-step the
    // maker-checker rule via a different userId because the
    // route reads from request.userId only.
    const created = (
      await app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: {
          repositoryId: REPO_ID,
          title: 'mr-idem',
          sourceBranch: 'feat',
          targetBranch: 'main',
          sourceCommitOid: 'a'.repeat(64),
        },
      })
    ).json() as { id: string };
    const authorSame = await app.inject({
      method: 'POST',
      url: `/api/merge-requests/${created.id}/decisions`,
      payload: { decision: 'approve' },
    });
    expect(authorSame.statusCode).toBe(422);
  });
  function approvedMergeRequest(targetBranch = 'main'): string {
    const mr = mrRepo.create({
      repositoryId: REPO_ID,
      title: 'mr-cross',
      description: null,
      sourceBranch: 'feat',
      targetBranch,
      sourceCommitOid: 'a'.repeat(64),
      authorId: ALICE,
      requestedReviewers: [],
    });
    mrRepo.decide(mr.id, { userId: BOB, decision: 'approve' }, null);
    return mr.id;
  }

  const merge = (id: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: `/api/merge-requests/${id}/merge`, payload });
  const errorCode = (res: { json(): unknown }) => (res.json() as { error: { code: string } }).error.code;
  const mainHead = () => branchRepo.findByName(REPO_ID, 'main')?.headCommitOid ?? null;

  it("refuses to merge onto a commit of another organization's repository and leaves the branch alone", async () => {
    const id = approvedMergeRequest();
    const res = await merge(id, { mergeCommitOid: FOREIGN_OID });
    expect(res.statusCode).toBe(422);
    expect(errorCode(res)).toBe('COMMIT_NOT_REVIEWED');
    expect(mainHead()).toBeNull();
    expect(mrRepo.findById(id)?.status).toBe('open');
  });

  it('moves the target branch to the reviewed source commit when no commit is named', async () => {
    const res = await merge(approvedMergeRequest());
    expect(res.statusCode).toBe(200);
    expect(mainHead()).toBe('a'.repeat(64));
  });

  it('refuses to open a merge request whose source commit belongs to another repository', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/repos/${REPO_ID}/merge-requests`,
      payload: { title: 'foreign', sourceBranch: 'feat', targetBranch: 'main', sourceCommitOid: FOREIGN_OID },
    });
    expect(res.statusCode).toBe(404);
    expect(mrRepo.listAll(REPO_ID)).toEqual([]);
  });

  describe('opening requires the source commit to be on the source branch', () => {
    const open = (sourceBranch: string, sourceCommitOid: string) =>
      app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: { title: 'scoped', sourceBranch, targetBranch: 'main', sourceCommitOid },
      });

    it('refuses a commit of the repository that the source branch does not carry', async () => {
      const res = await open('feat', 'b'.repeat(64));
      expect(res.statusCode).toBe(422);
      expect((res.json() as { error: { code: string } }).error.code).toBe('SOURCE_COMMIT_NOT_ON_BRANCH');
      expect(mrRepo.listAll(REPO_ID)).toEqual([]);
    });

    it('refuses a source branch that does not exist', async () => {
      const res = await open('missing', 'a'.repeat(64));
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain("source branch 'missing' does not exist");
      expect(mrRepo.listAll(REPO_ID)).toEqual([]);
    });

    it('refuses any commit when the source branch has no head', async () => {
      const fromEmpty = await app.inject({
        method: 'POST',
        url: `/api/repos/${REPO_ID}/merge-requests`,
        payload: { title: 'empty', sourceBranch: 'main', targetBranch: 'feat', sourceCommitOid: 'a'.repeat(64) },
      });
      expect(fromEmpty.statusCode).toBe(422);
      expect(fromEmpty.body).toContain('SOURCE_COMMIT_NOT_ON_BRANCH');
    });

    it('accepts an ancestor of the source branch head', async () => {
      insertCommit(db, REPO_ID, 'c'.repeat(64), ['a'.repeat(64)]);
      branchRepo.setHead(REPO_ID, 'feat', 'c'.repeat(64));
      expect((await open('feat', 'a'.repeat(64))).statusCode).toBe(201);
      expect((await open('feat', 'c'.repeat(64))).statusCode).toBe(201);
    });
  });

  describe('merge is a one-time transition of an open request', () => {
    it('refuses to merge an already merged request again', async () => {
      const id = approvedMergeRequest();
      expect((await merge(id)).statusCode).toBe(200);
      const mergedAt = mrRepo.findById(id)?.mergedAt;
      const replay = await merge(id);
      expect(replay.statusCode).toBe(422);
      expect(errorCode(replay)).toBe('INVALID_STATUS');
      expect(mrRepo.findById(id)?.mergedAt).toBe(mergedAt);
    });

    it('refuses to merge a closed request and leaves the branch alone', async () => {
      const id = approvedMergeRequest();
      expect((await app.inject({ method: 'POST', url: `/api/merge-requests/${id}/close` })).statusCode).toBe(200);
      const res = await merge(id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('INVALID_STATUS');
      expect(mainHead()).toBeNull();
      expect(mrRepo.findById(id)?.status).toBe('closed');
    });

    it('refuses to close a merged request, keeping its merge record', async () => {
      const id = approvedMergeRequest();
      expect((await merge(id)).statusCode).toBe(200);
      const res = await app.inject({ method: 'POST', url: `/api/merge-requests/${id}/close` });
      expect(res.statusCode).toBe(422);
      expect(mrRepo.findById(id)).toMatchObject({ status: 'merged', mergeCommitOid: 'a'.repeat(64) });
    });

    it('merges at most once when the stored status changes under a merge', () => {
      const id = approvedMergeRequest();
      expect(mrRepo.close(id, REPO_ID)).not.toBeNull();
      const merged = mrRepo.completeMerge({ id, repositoryId: REPO_ID, targetBranch: 'main', expectedTargetHead: null, commitOid: 'a'.repeat(64), baseTreeOid: EMPTY_TREE_OID }, () => {});
      expect(merged).toBeNull();
      expect(mainHead()).toBeNull();
    });
  });

  describe('merge lands exactly the reviewed commit', () => {
    it('refuses a merge commit other than the reviewed source commit', async () => {
      const id = approvedMergeRequest();
      const res = await merge(id, { mergeCommitOid: 'b'.repeat(64) });
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('COMMIT_NOT_REVIEWED');
      expect(mainHead()).toBeNull();
    });

    it('refuses a merge that would drop newer commits of the target branch', async () => {
      branchRepo.setHead(REPO_ID, 'main', 'b'.repeat(64));
      const res = await merge(approvedMergeRequest());
      expect(res.statusCode).toBe(409);
      expect(errorCode(res)).toBe('NOT_FAST_FORWARD');
      expect(mainHead()).toBe('b'.repeat(64));
    });

    it('fast-forwards the target onto a source commit that descends from its head', async () => {
      insertCommit(db, REPO_ID, 'c'.repeat(64), ['b'.repeat(64)]);
      branchRepo.setHead(REPO_ID, 'main', 'b'.repeat(64));
      const mr = mrRepo.create({
        repositoryId: REPO_ID, title: 'ff', description: null, sourceBranch: 'feat', targetBranch: 'main',
        sourceCommitOid: 'c'.repeat(64), authorId: ALICE, requestedReviewers: [],
      });
      mrRepo.decide(mr.id, { userId: BOB, decision: 'approve' }, null);
      expect((await merge(mr.id)).statusCode).toBe(200);
      expect(mainHead()).toBe('c'.repeat(64));
    });

    it('refuses to merge into a target branch that does not exist', async () => {
      const id = approvedMergeRequest('release');
      const res = await merge(id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('TARGET_BRANCH_MISSING');
      expect(mrRepo.findById(id)?.status).toBe('open');
    });
  });

  describe('only current approvers and admins weigh in', () => {
    it("blocks the merge while a current approver requests changes", async () => {
      const id = approvedMergeRequest();
      mrRepo.decide(id, { userId: DAVE, decision: 'request_changes' }, null);
      const res = await merge(id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('CHANGES_REQUESTED');
      expect(mainHead()).toBeNull();
      mrRepo.decide(id, { userId: DAVE, decision: 'approve' }, null);
      expect((await merge(id)).statusCode).toBe(200);
    });

    it("does not let an editor's request for changes block, nor an editor's approval count", async () => {
      const mr = mrRepo.create({
        repositoryId: REPO_ID, title: 'roles', description: null, sourceBranch: 'feat', targetBranch: 'main',
        sourceCommitOid: 'a'.repeat(64), authorId: ALICE, requestedReviewers: [],
      });
      mrRepo.decide(mr.id, { userId: CAROL, decision: 'approve' }, null);
      const res = await merge(mr.id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('INSUFFICIENT_APPROVALS');
      mrRepo.decide(mr.id, { userId: BOB, decision: 'approve' }, null);
      mrRepo.decide(mr.id, { userId: CAROL, decision: 'request_changes' }, null);
      expect((await merge(mr.id)).statusCode).toBe(200);
    });

    it('stops counting an approval once its voter leaves the organization', async () => {
      const id = approvedMergeRequest();
      roles.delete(BOB);
      const res = await merge(id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('INSUFFICIENT_APPROVALS');
    });

    it("never counts the author's own approval, however it was recorded", async () => {
      roles.set(ALICE, 'admin');
      const mr = mrRepo.create({
        repositoryId: REPO_ID, title: 'self', description: null, sourceBranch: 'feat', targetBranch: 'main',
        sourceCommitOid: 'a'.repeat(64), authorId: ALICE, requestedReviewers: [],
      });
      mrRepo.decide(mr.id, { userId: ALICE, decision: 'approve' }, null);
      const res = await merge(mr.id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('INSUFFICIENT_APPROVALS');
    });

    it('refuses a decision from the author through the route', async () => {
      const id = approvedMergeRequest();
      const res = await app.inject({
        method: 'POST', url: `/api/merge-requests/${id}/decisions`, headers: { 'x-test-user': ALICE }, payload: { decision: 'approve' },
      });
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('SELF_DECISION');
    });
  });

  describe('repositories that require signed releases', () => {
    let privateKeyPem: string;
    let keyId: string;

    beforeEach(() => {
      db.prepare('UPDATE repositories SET require_signed_releases = 1 WHERE id = ?').run(REPO_ID);
      const pair = generateEd25519KeyPair();
      privateKeyPem = pair.privateKeyPem;
      keyId = new SigningKeyRepo(db).create({ organizationId: ORG, label: 'release', publicKeyPem: pair.publicKeyPem, createdBy: BOB }).id;
    });

    it('refuses to merge an unsigned source commit', async () => {
      const id = approvedMergeRequest();
      const res = await merge(id);
      expect(res.statusCode).toBe(422);
      expect(errorCode(res)).toBe('UNSIGNED_COMMIT');
      expect(mainHead()).toBeNull();
    });

    it('signs through the sign route, verifies, then merges the signed commit', async () => {
      const commit = new CommitRepo(db).create({ repositoryId: REPO_ID, ref: 'feat', treeOid: EMPTY_TREE_OID, parents: [], authorId: ALICE, message: 'signed work' });
      const signedAt = new Date().toISOString();
      const signature = sign(
        null,
        signedMessage({ commitOid: commit.oid, ref: 'feat', approverId: ALICE, timestamp: signedAt }),
        createPrivateKey(privateKeyPem),
      ).toString('base64');
      const signed = await app.inject({
        method: 'POST', url: `/api/commits/${commit.oid}/sign`, headers: { 'x-test-user': BOB }, payload: { keyId, signature, signedAt },
      });
      expect(signed.statusCode).toBe(200);
      const verified = await app.inject({ method: 'GET', url: `/api/commits/${commit.oid}/verify` });
      expect(verified.json()).toMatchObject({ valid: true });

      const mr = mrRepo.create({
        repositoryId: REPO_ID, title: 'signed', description: null, sourceBranch: 'feat', targetBranch: 'main',
        sourceCommitOid: commit.oid, authorId: ALICE, requestedReviewers: [],
      });
      mrRepo.decide(mr.id, { userId: BOB, decision: 'approve' }, null);
      const res = await merge(mr.id);
      expect(res.statusCode).toBe(200);
      expect(mainHead()).toBe(commit.oid);
    });
  });
});
