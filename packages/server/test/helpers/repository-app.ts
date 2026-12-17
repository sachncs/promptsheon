import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type Database from 'better-sqlite3';
import type { OrgRole } from '@promptsheon/shared';
import { AuditChain } from '../../src/audit/chain.js';
import { RepositoryService } from '../../src/application/repository-service.js';
import { BranchRepo } from '../../src/repos/branch.js';
import { CommitRepo } from '../../src/repos/commit.js';
import { MergeRequestRepo } from '../../src/repos/mr.js';
import { RepoRepo } from '../../src/repos/repo.js';
import { EMPTY_TREE_OID, RepoStore } from '../../src/repos/repo-store.js';
import { SigningKeyRepo } from '../../src/repos/signing-key.js';
import { TagRepo } from '../../src/repos/tag.js';
import { registerCommitRoutes } from '../../src/routes/commits.js';
import { registerContentsRoutes } from '../../src/routes/contents.js';
import { registerMergeRequestRoutes } from '../../src/routes/mr.js';
import { registerRepoRoutes } from '../../src/routes/repo.js';
import { buildTestDb } from './db.js';
import { capabilityBindingService } from './capability-binding.js';
import { registerCapabilityBindingRoutes } from '../../src/routes/capability-binding.js';
import { gatedRouteApp, type TestCaller } from './gated-route-app.js';

const STAMP = '2026-01-01T00:00:00Z';

/** The organizations, people and repositories {@link buildRepositoryApp} seeds. */
export const REPOSITORY_FIXTURE = {
  org: '00000000-0000-4000-8000-0000000000a1',
  otherOrg: '00000000-0000-4000-8000-0000000000b1',
  repo: 'b11f3228-eb7e-49f8-b887-a6b3ee8ee9e9',
  otherRepo: 'd2a9c4b7-6e15-4c8e-a0f1-7b3e5d9c2a41',
  /** Organization members, each by the role the access matrix sees. */
  users: { editor: 'user-editor', approver: 'user-approver', viewer: 'user-viewer', admin: 'user-admin', outsider: 'user-outsider' },
  /** Commits of the organization's repository; `head` descends from `base`. */
  commits: { base: 'a'.repeat(64), head: 'b'.repeat(64) },
  /** A commit of the other organization's repository. */
  foreignCommit: 'f'.repeat(64),
} as const;

const ROLES: ReadonlyMap<string, OrgRole> = new Map<string, OrgRole>([
  [REPOSITORY_FIXTURE.users.editor, 'editor'],
  [REPOSITORY_FIXTURE.users.approver, 'approver'],
  [REPOSITORY_FIXTURE.users.viewer, 'viewer'],
  [REPOSITORY_FIXTURE.users.admin, 'admin'],
]);

/** A seeded database and an app serving the repository, commit and merge request routes over it. */
export interface RepositoryApp {
  app: FastifyInstance;
  /** Sends `options` as `who`, by default the organization's editor. */
  inject(options: InjectOptions, who?: Partial<TestCaller>): Promise<LightMyRequestResponse>;
  db: Database.Database;
  tags: TagRepo;
  commits: CommitRepo;
  mergeRequests: MergeRequestRepo;
  signingKeys: SigningKeyRepo;
  close(): Promise<void>;
}

/** Inserts a commit of `repositoryId` on `main` authored by `authorId`. */
export function insertCommit(db: Database.Database, repositoryId: string, oid: string, parents: string[] = [], authorId = 'system'): void {
  db.prepare(
    `INSERT INTO repo_commits (oid, repository_id, ref, tree_oid, parents, author_id, message, timestamp)
     VALUES (?, ?, 'main', ?, ?, ?, 'seed', ?)`,
  ).run(oid, repositoryId, EMPTY_TREE_OID, JSON.stringify(parents), authorId, STAMP);
}

function seed(db: Database.Database): void {
  const { org, otherOrg, repo, otherRepo, users, commits, foreignCommit } = REPOSITORY_FIXTURE;
  const insertUser = db.prepare(`INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', ?, ?)`);
  for (const userId of ['system', ...Object.values(users)]) insertUser.run(userId, `${userId}@example.test`, userId, STAMP, STAMP);
  const insertOrg = db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  insertOrg.run(org, 'Org', 'org', STAMP, STAMP);
  insertOrg.run(otherOrg, 'Other', 'other', STAMP, STAMP);
  const insertWorkspace = db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'ws', '', ?, ?, ?)`);
  insertWorkspace.run('ws-org', org, STAMP, STAMP);
  insertWorkspace.run('ws-other', otherOrg, STAMP, STAMP);
  const insertRepository = db.prepare(
    `INSERT INTO repositories (id, workspace_id, name, slug, description, default_branch, visibility, min_approvers, require_signed_releases, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', 'main', 'private', 1, 0, ?, ?)`,
  );
  insertRepository.run(repo, 'ws-org', 'r', 'r', STAMP, STAMP);
  insertRepository.run(otherRepo, 'ws-other', 'o', 'o', STAMP, STAMP);
  insertCommit(db, repo, commits.base);
  insertCommit(db, repo, commits.head, [commits.base]);
  insertCommit(db, otherRepo, foreignCommit);
  const insertBranch = db.prepare(
    `INSERT INTO branches (id, repository_id, name, head_commit_oid, is_protected, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  insertBranch.run('br-main', repo, 'main', null, STAMP, STAMP);
  insertBranch.run('br-feat', repo, 'feat', commits.head, STAMP, STAMP);
  insertBranch.run('br-other-feat', otherRepo, 'feat', foreignCommit, STAMP, STAMP);
}

/**
 * Builds a seeded database and an app serving the repository, contents, commit,
 * merge request and capability binding routes behind the production access matrix. Requests act as
 * the organization's editor unless {@link RepositoryApp.inject} names someone else.
 */
export async function buildRepositoryApp(): Promise<RepositoryApp> {
  const db = buildTestDb();
  seed(db);
  const repositoryService = new RepositoryService(new RepoRepo(db));
  const branchRepo = new BranchRepo(db);
  const tags = new TagRepo(db);
  const commits = new CommitRepo(db);
  const mergeRequests = new MergeRequestRepo(db);
  const signingKeys = new SigningKeyRepo(db);
  const repoStore = new RepoStore(db);
  const capabilitySync = capabilityBindingService(db, repositoryService);

  const editor: TestCaller = { orgId: REPOSITORY_FIXTURE.org, userId: REPOSITORY_FIXTURE.users.editor, role: 'editor' };
  let caller = editor;
  const app = await gatedRouteApp(() => caller, (instance) => {
    registerRepoRoutes(instance, { repositoryService, branchRepo, tagRepo: tags, commitRepo: commits, signingKeyRepo: signingKeys, repoStore, auditChain: new AuditChain(db) });
    registerContentsRoutes(instance, { repositoryService, branchRepo, repoStore });
    registerCommitRoutes(instance, { repositoryService, branchRepo, repoStore, commitRepo: commits, capabilitySync });
    registerMergeRequestRoutes(instance, {
      repositoryService,
      branchRepo,
      mrRepo: mergeRequests,
      commitRepo: commits,
      signingKeyRepo: signingKeys,
      voterRole: (organizationId, userId) => (organizationId === REPOSITORY_FIXTURE.org ? ROLES.get(userId) ?? null : null),
      repoStore,
      capabilitySync,
    });
    registerCapabilityBindingRoutes(instance, capabilitySync);
  });
  return {
    app, db, tags, commits, mergeRequests, signingKeys,
    inject(options, who = {}) {
      caller = { ...editor, ...who };
      return app.inject(options);
    },
    async close() {
      await app.close();
      db.close();
    },
  };
}
