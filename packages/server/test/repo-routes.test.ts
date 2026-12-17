import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RepoRepo } from '../src/repos/repo.js';
import { BranchRepo } from '../src/repos/branch.js';
import { TagRepo } from '../src/repos/tag.js';
import { RepoStore } from '../src/repos/repo-store.js';
import { MergeRequestRepo } from '../src/repos/mr.js';
import { registerMergeRequestRoutes } from '../src/routes/mr.js';
import { CommitRepo } from '../src/repos/commit.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { registerRepoRoutes } from '../src/routes/repo.js';
import { AuditChain } from '../src/audit/chain.js';
import { registerContentsRoutes } from '../src/routes/contents.js';
import { registerCommitRoutes } from '../src/routes/commits.js';
import { RepositoryService } from '../src/application/repository-service.js';
import { capabilityBindingService } from './helpers/capability-binding.js';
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

const WS_ID = 'a3c642fe-b277-412c-a6e6-3a8c66f68589';
const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';

describe('repository / branch / file / commit round-trip', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let repoRepo: RepoRepo;
  let branchRepo: BranchRepo;
  let tagRepo: TagRepo;
  let repoStore: RepoStore;
  let commitRepo: CommitRepo;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    db.prepare(
      `INSERT INTO workspaces (id, name, organization, created_at, updated_at) VALUES (?, 'ws', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run(WS_ID);
    db.prepare(
      `INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('system', 's@s.l', 'system', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Org A', 'org-a', ?, ?)`)
      .run(ORG_A, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    db.prepare('UPDATE workspaces SET org_id = ? WHERE id = ?').run(ORG_A, WS_ID);
    repoRepo = new RepoRepo(db);
    branchRepo = new BranchRepo(db);
    tagRepo = new TagRepo(db);
    repoStore = new RepoStore(db);
    commitRepo = new CommitRepo(db);

    app = Fastify();
    registerErrorHandler(app);
    await app.register(async (instance) => {
      instance.addHook('onRequest', async (request) => {
        // Requests act for the workspace's organization unless a test names another, or none.
        // An agent credential (SVID) carries only its organization, no member context.
        const agentOrg = request.headers['x-test-agent-org'];
        if (typeof agentOrg === 'string') {
          request.agentOrgId = agentOrg;
          request.orgContextBypass = true;
          return;
        }
        const header = request.headers['x-test-org'];
        const orgId = header === undefined ? ORG_A : header;
        if (typeof orgId === 'string' && orgId !== 'none') {
          request.orgContext = { userId: 'tester', orgId, role: 'admin' };
        }
      });
      await registerRepoRoutes(instance, {
        repositoryService: new RepositoryService(repoRepo),
        branchRepo,
        tagRepo,
        commitRepo,
        signingKeyRepo: new SigningKeyRepo(db),
        repoStore,
        auditChain: new AuditChain(db),
      });
      await registerContentsRoutes(instance, {
        repositoryService: new RepositoryService(repoRepo),
        branchRepo,
        repoStore,
      });
      await registerCommitRoutes(instance, {
        repositoryService: new RepositoryService(repoRepo),
        branchRepo,
        repoStore,
        commitRepo,
        capabilitySync: capabilityBindingService(db, new RepositoryService(repoRepo)),
      });
      await registerMergeRequestRoutes(instance, {
        repositoryService: new RepositoryService(repoRepo),
        branchRepo,
        mrRepo: new MergeRequestRepo(db),
        commitRepo,
        signingKeyRepo: new SigningKeyRepo(db),
        // The test's requests author as 'system'; 'reviewer' is the organization's approver.
        voterRole: (_organizationId, userId) => (userId === 'reviewer' ? 'approver' : null),
        repoStore,
        capabilitySync: capabilityBindingService(db, new RepositoryService(repoRepo)),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('creates a repo and auto-creates the default branch', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/repos',
      payload: { workspaceId: WS_ID, name: 'refund-triage', minApprovers: 1, requireSignedReleases: false },
    });
    expect(res.statusCode).toBe(201);
    const repo = res.json() as { id: string; defaultBranch: string };
    expect(repo.defaultBranch).toBe('main');

    const branches = await app.inject({ method: 'GET', url: `/api/repos/${repo.id}/branches` });
    expect(branches.statusCode).toBe(200);
    const list = branches.json() as Array<{ name: string }>;
    expect(list.find((b) => b.name === 'main')).toBeDefined();
  });

  it('rejects duplicate repo creation with 409', async () => {
    const create = { workspaceId: WS_ID, name: 'repo-x' };
    const first = await app.inject({ method: 'POST', url: '/api/repos', payload: create });
    expect(first.statusCode).toBe(201);
    const dup = await app.inject({ method: 'POST', url: '/api/repos', payload: create });
    expect(dup.statusCode).toBe(409);
  });

  it('does not expose a repository through a different organization context', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers: { 'x-test-org': ORG_A },
      payload: { workspaceId: WS_ID, name: 'tenant-repo' },
    });
    expect(created.statusCode).toBe(201);
    const repo = created.json() as { id: string };

    const hidden = await app.inject({
      method: 'GET',
      url: `/api/repos/${repo.id}`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(hidden.statusCode).toBe(404);
  });

  it("confines an agent credential to its own organization's repositories", async () => {
    const created = await app.inject({ method: 'POST', url: '/api/repos', payload: { workspaceId: WS_ID, name: 'tenant-repo' } });
    const repo = created.json() as { id: string };

    const foreign = await app.inject({ method: 'GET', url: `/api/repos/${repo.id}`, headers: { 'x-test-agent-org': ORG_B } });
    const foreignList = await app.inject({ method: 'GET', url: `/api/repos?workspaceId=${WS_ID}`, headers: { 'x-test-agent-org': ORG_B } });
    const own = await app.inject({ method: 'GET', url: `/api/repos/${repo.id}`, headers: { 'x-test-agent-org': ORG_A } });

    expect([foreign.statusCode, foreignList.statusCode, own.statusCode]).toEqual([404, 404, 200]);
  });

  it('refuses every repository route to a caller without an organization', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/repos', payload: { workspaceId: WS_ID, name: 'tenant-repo' } });
    expect(created.statusCode).toBe(201);
    const repo = created.json() as { id: string };
    const anonymous = { 'x-test-org': 'none' };

    const responses = await Promise.all([
      app.inject({ method: 'GET', url: `/api/repos/${repo.id}`, headers: anonymous }),
      app.inject({ method: 'GET', url: `/api/repos?workspaceId=${WS_ID}`, headers: anonymous }),
      app.inject({ method: 'PATCH', url: `/api/repos/${repo.id}`, headers: anonymous, payload: { description: 'x' } }),
      app.inject({ method: 'POST', url: '/api/repos', headers: anonymous, payload: { workspaceId: WS_ID, name: 'other' } }),
      app.inject({ method: 'GET', url: `/api/repos/${repo.id}/contents`, headers: anonymous }),
      app.inject({ method: 'GET', url: `/api/repos/${repo.id}/commits?ref=main`, headers: anonymous }),
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404, 404, 404, 404, 404]);
  });

  it('rejects malformed repository route parameters before repository access', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/repos/not-a-uuid' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('refuses to delete the default branch', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        payload: { workspaceId: WS_ID, name: 'r' },
      })
    ).json() as { id: string };
    const res = await app.inject({ method: 'DELETE', url: `/api/repos/${created.id}/branches/main` });
    expect(res.statusCode).toBe(422);
  });

  it('round-trip: stage a file, commit, read content back', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        // No review required, so the default branch takes direct commits.
        payload: { workspaceId: WS_ID, name: 'r', minApprovers: 0 },
      })
    ).json() as { id: string };

    const put = await app.inject({
      method: 'PUT',
      url: `/api/repos/${created.id}/contents/prompts/main.md?ref=main`,
      payload: { path: 'prompts/main.md', content: 'You are an assistant.', ref: 'main' },
    });
    expect(put.statusCode).toBe(200);
    const blob = put.json() as { blobOid: string };
    expect(blob.blobOid).toMatch(/^[0-9a-f]{64}$/);

    const commit = await app.inject({
      method: 'POST',
      url: `/api/repos/${created.id}/commits`,
      payload: { ref: 'main', message: 'first commit' },
    });
    expect(commit.statusCode).toBe(201);
    const c = commit.json() as { oid: string; treeOid: string; parents: string[] };
    expect(c.parents).toEqual([]);
    expect(c.treeOid).toMatch(/^[0-9a-f]{64}$/);

    const get = await app.inject({
      method: 'GET',
      url: `/api/repos/${created.id}/contents/prompts/main.md?ref=main`,
    });
    expect(get.statusCode).toBe(200);
    const read = get.json() as { content: string; blobOid: string };
    expect(read.content).toBe('You are an assistant.');
    expect(read.blobOid).toBe(blob.blobOid);

    const list = await app.inject({
      method: 'GET',
      url: `/api/repos/${created.id}/commits?ref=main`,
    });
    const commits = list.json() as Array<{ oid: string; message: string }>;
    expect(commits.length).toBe(1);
    expect(commits[0]?.message).toBe('first commit');
  });

  it('same content twice → same blob oid (deduplication)', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        payload: { workspaceId: WS_ID, name: 'r' },
      })
    ).json() as { id: string };
    const a = (
      await app.inject({
        method: 'PUT',
        url: `/api/repos/${created.id}/contents/file.md?ref=main`,
        payload: { path: 'file.md', content: 'hello', ref: 'main' },
      })
    ).json() as { blobOid: string };
    const b = (
      await app.inject({
        method: 'PUT',
        url: `/api/repos/${created.id}/contents/other.md?ref=main`,
        payload: { path: 'other.md', content: 'hello', ref: 'main' },
      })
    ).json() as { blobOid: string };
    expect(a.blobOid).toBe(b.blobOid);
  });

  it('normalises an upstream "../" path so it cannot escape the repo', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/repos',
        // No approvals required, so main accepts staged files.
        payload: { workspaceId: WS_ID, name: 'r', minApprovers: 0 },
      })
    ).json() as { id: string };
    const res = await app.inject({
      method: 'PUT',
      url: `/api/repos/${created.id}/contents/x?ref=main`,
      payload: { path: '../etc/passwd', content: 'x', ref: 'main' },
    });
    // The URL path is `/x` so it stores under the repo root regardless
    // of what the body says — `pathRaw` from the URL wins by design.
    expect(res.statusCode).toBe(200);
    const list = (
      await app.inject({
        method: 'GET',
        url: `/api/repos/${created.id}/contents?ref=main`,
      })
    ).json() as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual(['x']);
  });
  describe('caller-supplied commit oids', () => {
    const OTHER_WS = 'c5d7a1e0-4b1f-4f43-9d55-0d1f1c3a9b10';
    const OTHER_REPO = 'd2a9c4b7-6e15-4c8e-a0f1-7b3e5d9c2a41';

    /** Another organization's repository with one commit; returns that commit's oid. */
    function foreignCommit(): string {
      db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Org B', 'org-b', ?, ?)`)
        .run(ORG_B, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      db.prepare(
        `INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'b', '', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      ).run(OTHER_WS, ORG_B);
      db.prepare(
        `INSERT INTO repositories (id, workspace_id, name, slug, description, default_branch, visibility, min_approvers, require_signed_releases, created_at, updated_at)
         VALUES (?, ?, 'b', 'b', '', 'main', 'private', 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      ).run(OTHER_REPO, OTHER_WS);
      return commitRepo.create({ repositoryId: OTHER_REPO, ref: 'main', treeOid: 't', parents: [], authorId: 'system', message: 'secret' }).oid;
    }

    async function repoWithCommit(): Promise<{ id: string; oid: string }> {
      const { id } = (await app.inject({ method: 'POST', url: '/api/repos', payload: { workspaceId: WS_ID, name: 'mine', minApprovers: 0 } })).json() as { id: string };
      const { oid } = (await app.inject({ method: 'POST', url: `/api/repos/${id}/commits`, payload: { ref: 'main', message: 'first' } })).json() as { oid: string };
      return { id, oid };
    }

    it("refuses a branch headed at another organization's commit", async () => {
      const foreign = foreignCommit();
      const { id } = await repoWithCommit();
      const res = await app.inject({ method: 'POST', url: `/api/repos/${id}/branches`, payload: { name: 'stolen', headCommitOid: foreign } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'commit not found' } });
      expect(branchRepo.findByName(id, 'stolen')).toBeNull();
    });

    it("refuses a tag on another organization's commit", async () => {
      const foreign = foreignCommit();
      const { id } = await repoWithCommit();
      const res = await app.inject({ method: 'POST', url: `/api/repos/${id}/tags`, payload: { name: 'v1', commitOid: foreign } });
      expect(res.statusCode).toBe(404);
      expect(tagRepo.list(id)).toEqual([]);
    });

    it("refuses a commit whose parent is another organization's commit", async () => {
      const foreign = foreignCommit();
      const { id } = await repoWithCommit();
      const res = await app.inject({ method: 'POST', url: `/api/repos/${id}/commits`, payload: { ref: 'main', message: 'graft', parents: [foreign] } });
      expect(res.statusCode).toBe(404);
      expect(commitRepo.listForRef(id, 'main').map((commit) => commit.message)).toEqual(['first']);
    });

    it('accepts branches, tags and parents that are commits of the same repository', async () => {
      const { id, oid } = await repoWithCommit();
      const branch = await app.inject({ method: 'POST', url: `/api/repos/${id}/branches`, payload: { name: 'feat', headCommitOid: oid } });
      expect(branch.statusCode).toBe(201);
      expect((branch.json() as { headCommitOid: string }).headCommitOid).toBe(oid);
      const tag = await app.inject({ method: 'POST', url: `/api/repos/${id}/tags`, payload: { name: 'v1', commitOid: oid } });
      expect(tag.statusCode).toBe(201);
      const child = await app.inject({ method: 'POST', url: `/api/repos/${id}/commits`, payload: { ref: 'main', message: 'second', parents: [oid] } });
      expect(child.statusCode).toBe(201);
      expect((child.json() as { parents: string[] }).parents).toEqual([oid]);
    });
  });

  describe('protected branches move only through a merge', () => {
    async function createRepo(settings: { minApprovers?: number; requireSignedReleases?: boolean }): Promise<string> {
      const res = await app.inject({ method: 'POST', url: '/api/repos', payload: { workspaceId: WS_ID, name: `r-${Math.random()}`, ...settings } });
      expect(res.statusCode).toBe(201);
      return (res.json() as { id: string }).id;
    }
    const commitTo = (id: string, ref: string) =>
      app.inject({ method: 'POST', url: `/api/repos/${id}/commits`, payload: { ref, message: 'direct' } });

    it('refuses a direct commit to the default branch of a repository that requires approvals', async () => {
      const id = await createRepo({ minApprovers: 1 });
      const res = await commitTo(id, 'main');
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'PROTECTED_BRANCH' } });
      expect(branchRepo.findByName(id, 'main')?.headCommitOid).toBeNull();
      expect(commitRepo.listForRef(id, 'main')).toEqual([]);
    });

    it('refuses a direct commit to the default branch of a repository that requires signed releases', async () => {
      const id = await createRepo({ minApprovers: 0, requireSignedReleases: true });
      expect((await commitTo(id, 'main')).statusCode).toBe(409);
    });

    it('refuses a direct commit to a protected branch that is not the default', async () => {
      const id = await createRepo({ minApprovers: 1 });
      branchRepo.create({ repositoryId: id, name: 'release', headCommitOid: null, isProtected: true });
      expect((await commitTo(id, 'release')).statusCode).toBe(409);
    });

    it('accepts commits to an unprotected branch, the path work takes to a merge request', async () => {
      const id = await createRepo({ minApprovers: 1 });
      expect((await app.inject({ method: 'POST', url: `/api/repos/${id}/branches`, payload: { name: 'feat', fromBranch: 'main' } })).statusCode).toBe(201);
      const res = await commitTo(id, 'feat');
      expect(res.statusCode).toBe(201);
      expect(branchRepo.findByName(id, 'feat')?.headCommitOid).toBe((res.json() as { oid: string }).oid);
    });

    it('refuses to delete a protected branch, which could then be recreated unprotected', async () => {
      const id = await createRepo({ minApprovers: 1 });
      branchRepo.create({ repositoryId: id, name: 'release', headCommitOid: null, isProtected: true });
      const res = await app.inject({ method: 'DELETE', url: `/api/repos/${id}/branches/release` });
      expect(res.statusCode).toBe(422);
      expect(branchRepo.findByName(id, 'release')).not.toBeNull();
    });

    it('refuses to tag an unsigned commit in a repository that requires signed releases', async () => {
      const id = await createRepo({ minApprovers: 0, requireSignedReleases: true });
      const oid = commitRepo.create({ repositoryId: id, ref: 'feat', treeOid: 't', parents: [], authorId: 'system', message: 'unsigned' }).oid;
      const res = await app.inject({ method: 'POST', url: `/api/repos/${id}/tags`, payload: { name: 'v1', commitOid: oid } });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: { code: 'UNSIGNED_COMMIT' } });
      expect(tagRepo.list(id)).toEqual([]);
    });
  });
  describe("a merge carries the reviewed commit's files", () => {
    async function createRepo(settings: { minApprovers?: number } = {}): Promise<string> {
      const res = await app.inject({ method: 'POST', url: '/api/repos', payload: { workspaceId: WS_ID, name: `m-${Math.random()}`, ...settings } });
      expect(res.statusCode).toBe(201);
      return (res.json() as { id: string }).id;
    }
    const branch = (id: string, name: string, fromBranch?: string) =>
      app.inject({ method: 'POST', url: `/api/repos/${id}/branches`, payload: fromBranch ? { name, fromBranch } : { name } });
    const stage = (id: string, ref: string, path: string, content: string) =>
      app.inject({ method: 'PUT', url: `/api/repos/${id}/contents/${path}?ref=${encodeURIComponent(ref)}`, payload: { path, content } });
    async function commit(id: string, ref: string): Promise<string> {
      const res = await app.inject({ method: 'POST', url: `/api/repos/${id}/commits`, payload: { ref, message: `change on ${ref}` } });
      expect(res.statusCode).toBe(201);
      return (res.json() as { oid: string }).oid;
    }
    const files = async (id: string, ref: string) =>
      ((await app.inject({ method: 'GET', url: `/api/repos/${id}/contents?ref=${encodeURIComponent(ref)}` })).json() as Array<{ path: string }>).map((entry) => entry.path);
    const read = async (id: string, ref: string, path: string) =>
      ((await app.inject({ method: 'GET', url: `/api/repos/${id}/contents/${path}?ref=${encodeURIComponent(ref)}` })).json() as { content: string }).content;
    /** Opens a merge request from `source` into `target`, approves it as the approver, and merges it. */
    async function mergeThroughReview(id: string, source: string, target: string, sourceCommitOid: string) {
      db.prepare(`INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at) VALUES ('reviewer', 'r@r.l', 'reviewer', 'approver', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
      const opened = await app.inject({
        method: 'POST', url: `/api/repos/${id}/merge-requests`,
        payload: { title: `${source} into ${target}`, sourceBranch: source, targetBranch: target, sourceCommitOid },
      });
      expect(opened.statusCode).toBe(201);
      const mrId = (opened.json() as { id: string }).id;
      new MergeRequestRepo(db).decide(mrId, { userId: 'reviewer', decision: 'approve' }, null);
      return { mrId, merged: await app.inject({ method: 'POST', url: `/api/merge-requests/${mrId}/merge`, payload: {} }) };
    }

    it('lands the merged files on a protected target, and each later merge adds to them', async () => {
      const id = await createRepo({ minApprovers: 1 });
      expect((await branch(id, 'change/one', 'main')).statusCode).toBe(201);
      expect((await stage(id, 'change/one', 'prompts/a.md', 'first')).statusCode).toBe(200);
      const first = await commit(id, 'change/one');
      expect((await mergeThroughReview(id, 'change/one', 'main', first)).merged.statusCode).toBe(200);
      expect(branchRepo.findByName(id, 'main')?.headCommitOid).toBe(first);
      expect(await files(id, 'main')).toEqual(['prompts/a.md']);
      expect(await read(id, 'main', 'prompts/a.md')).toBe('first');

      // A branch started from main after the merge starts with main's files, so the second change
      // keeps the first file rather than replacing main's tree with only its own.
      expect((await branch(id, 'change/two', 'main')).statusCode).toBe(201);
      expect(await files(id, 'change/two')).toEqual(['prompts/a.md']);
      expect((await stage(id, 'change/two', 'prompts/b.md', 'second')).statusCode).toBe(200);
      const second = await commit(id, 'change/two');
      expect((await mergeThroughReview(id, 'change/two', 'main', second)).merged.statusCode).toBe(200);
      expect(await files(id, 'main')).toEqual(['prompts/a.md', 'prompts/b.md']);
    });

    it('refuses to stage or unstage files on a protected branch, whose files are its head commit', async () => {
      const id = await createRepo({ minApprovers: 1 });
      const staged = await stage(id, 'main', 'x.md', 'direct');
      expect(staged.statusCode).toBe(409);
      expect(staged.json()).toMatchObject({ error: { code: 'PROTECTED_BRANCH' } });
      const unstaged = await app.inject({ method: 'DELETE', url: `/api/repos/${id}/contents/x.md?ref=main` });
      expect(unstaged.statusCode).toBe(409);
      expect(await files(id, 'main')).toEqual([]);
    });

    it('starts a branch with its head commit\'s files, not the staged files of the branch it starts from', async () => {
      const id = await createRepo({ minApprovers: 0 });
      expect((await stage(id, 'main', 'committed.md', 'c')).statusCode).toBe(200);
      await commit(id, 'main');
      expect((await stage(id, 'main', 'staged-only.md', 's')).statusCode).toBe(200);
      expect((await branch(id, 'feat', 'main')).statusCode).toBe(201);
      expect(await files(id, 'feat')).toEqual(['committed.md']);
    });

    it('refuses a branch from a source branch that does not exist', async () => {
      const id = await createRepo();
      const res = await branch(id, 'feat', 'no-such-branch');
      expect(res.statusCode).toBe(404);
      expect(branchRepo.findByName(id, 'feat')).toBeNull();
    });

    it('refuses to merge over staged files an unprotected target holds, and changes nothing', async () => {
      const id = await createRepo({ minApprovers: 0 });
      expect((await branch(id, 'feat', 'main')).statusCode).toBe(201);
      expect((await stage(id, 'feat', 'a.md', 'reviewed')).statusCode).toBe(200);
      const reviewed = await commit(id, 'feat');
      expect((await stage(id, 'main', 'wip.md', 'not committed')).statusCode).toBe(200);

      const { mrId, merged } = await mergeThroughReview(id, 'feat', 'main', reviewed);
      expect(merged.statusCode).toBe(409);
      expect(merged.json()).toMatchObject({ error: { code: 'TARGET_HAS_UNCOMMITTED_CHANGES' } });
      expect(branchRepo.findByName(id, 'main')?.headCommitOid).toBeNull();
      expect(new MergeRequestRepo(db).findById(mrId)?.status).toBe('open');
      expect(await files(id, 'main')).toEqual(['wip.md']);
    });

    it('records the files of a commit made before trees were recorded while its branch still matches it', async () => {
      const id = await createRepo({ minApprovers: 1 });
      expect((await branch(id, 'feat', 'main')).statusCode).toBe(201);
      expect((await stage(id, 'feat', 'a.md', 'legacy')).statusCode).toBe(200);
      const legacy = await commit(id, 'feat');
      db.prepare('DELETE FROM repo_commit_trees WHERE repository_id = ?').run(id);

      expect((await mergeThroughReview(id, 'feat', 'main', legacy)).merged.statusCode).toBe(200);
      expect(await files(id, 'main')).toEqual(['a.md']);
      expect(db.prepare('SELECT COUNT(*) AS n FROM repo_commit_trees WHERE repository_id = ?').get(id)).toEqual({ n: 1 });
    });

    it("refuses to merge a commit whose files were never recorded and can't be recovered", async () => {
      const id = await createRepo({ minApprovers: 1 });
      expect((await branch(id, 'feat', 'main')).statusCode).toBe(201);
      expect((await stage(id, 'feat', 'a.md', 'legacy')).statusCode).toBe(200);
      const legacy = await commit(id, 'feat');
      db.prepare('DELETE FROM repo_commit_trees WHERE repository_id = ?').run(id);
      expect((await stage(id, 'feat', 'a.md', 'edited since')).statusCode).toBe(200);

      const { mrId, merged } = await mergeThroughReview(id, 'feat', 'main', legacy);
      expect(merged.statusCode).toBe(409);
      expect(merged.json()).toMatchObject({ error: { code: 'COMMIT_TREE_UNAVAILABLE' } });
      expect(branchRepo.findByName(id, 'main')?.headCommitOid).toBeNull();
      expect(new MergeRequestRepo(db).findById(mrId)?.status).toBe('open');
    });
  });
});
