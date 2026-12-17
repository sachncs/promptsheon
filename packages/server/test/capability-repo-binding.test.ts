import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CapabilityRepoBinding, CapabilityVersion, RepositoryPathBinding } from '@promptsheon/shared';
import { buildRepositoryApp, REPOSITORY_FIXTURE, type RepositoryApp } from './helpers/repository-app.js';

/**
 * One version system for prompts: a capability bound to a repository file takes its next version
 * from each merge (or direct commit) that changes the file, through the same validation and
 * security scan as POST /api/manifests, and a change the capability could not take is refused
 * before the branch moves.
 */

const STAMP = '2026-12-17T00:00:00Z';
const CAPABILITY = '6f1c2a5e-0d3b-4c7a-9e8f-1a2b3c4d5e01';
const SECOND_CAPABILITY = '6f1c2a5e-0d3b-4c7a-9e8f-1a2b3c4d5e02';
const FOREIGN_CAPABILITY = '6f1c2a5e-0d3b-4c7a-9e8f-1a2b3c4d5e09';
const BOUND_PATH = 'agents/city-namer.json';
const { otherOrg, repo, otherRepo, users } = REPOSITORY_FIXTURE;

const manifestFile = (systemPrompt: string) => JSON.stringify({ prompt: { systemPrompt, userTemplate: '{{input}}' } });

describe('capability repository bindings', () => {
  let ctx: RepositoryApp;

  beforeEach(async () => {
    ctx = await buildRepositoryApp();
    const insertProject = ctx.db.prepare('INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    insertProject.run('proj-org', 'ws-org', 'Agents', STAMP, STAMP);
    insertProject.run('proj-other', 'ws-other', 'Theirs', STAMP, STAMP);
    const insertCapability = ctx.db.prepare('INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    insertCapability.run(CAPABILITY, 'proj-org', 'City namer', STAMP, STAMP);
    insertCapability.run(SECOND_CAPABILITY, 'proj-org', 'Greeter', STAMP, STAMP);
    insertCapability.run(FOREIGN_CAPABILITY, 'proj-other', 'Foreign', STAMP, STAMP);
  });

  afterEach(async () => {
    await ctx.close();
  });

  const asApprover = { userId: users.approver, role: 'approver' as const };
  const asAdmin = { userId: users.admin, role: 'admin' as const };

  /** Stages `files` on `branch` and commits them there as the editor, returning the commit oid. */
  async function commitOn(branch: string, files: Record<string, string>, message = 'change'): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      const staged = await ctx.inject({ method: 'PUT', url: `/api/repos/${repo}/contents/${path}?ref=${branch}`, payload: { path, content } });
      expect(staged.statusCode, staged.body).toBe(200);
    }
    const committed = await ctx.inject({ method: 'POST', url: `/api/repos/${repo}/commits`, payload: { ref: branch, message } });
    expect(committed.statusCode, committed.body).toBe(201);
    return committed.json<{ oid: string }>().oid;
  }

  /** Opens a merge request of `feat`'s commit into `main` and has the approver approve it. */
  async function approvedMergeRequest(commitOid: string): Promise<string> {
    const opened = await ctx.inject({
      method: 'POST',
      url: `/api/repos/${repo}/merge-requests`,
      payload: { title: 'Change the namer', sourceBranch: 'feat', targetBranch: 'main', sourceCommitOid: commitOid },
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const id = opened.json<{ id: string }>().id;
    const approved = await ctx.inject({ method: 'POST', url: `/api/merge-requests/${id}/decisions`, payload: { decision: 'approve' } }, asApprover);
    expect(approved.statusCode, approved.body).toBe(200);
    return id;
  }

  const merge = (id: string) => ctx.inject({ method: 'POST', url: `/api/merge-requests/${id}/merge`, payload: {} });

  /** Lands `files` on main through a reviewed merge request, returning the merged commit. */
  async function mergeToMain(files: Record<string, string>): Promise<string> {
    const oid = await commitOn('feat', files);
    const merged = await merge(await approvedMergeRequest(oid));
    expect(merged.statusCode, merged.body).toBe(200);
    return oid;
  }

  const bind = (body: Record<string, unknown>, who: Parameters<RepositoryApp['inject']>[1] = asApprover, capabilityId = CAPABILITY) =>
    ctx.inject({ method: 'PUT', url: `/api/capabilities/${capabilityId}/repo-binding`, payload: body }, who);

  const bindingOf = async (capabilityId = CAPABILITY) =>
    (await ctx.inject({ method: 'GET', url: `/api/capabilities/${capabilityId}/repo-binding` })).json<{ binding: CapabilityRepoBinding | null }>().binding;

  const versionsOf = (capabilityId = CAPABILITY) =>
    ctx.db.prepare('SELECT * FROM capability_versions WHERE capability_id = ? ORDER BY version').all(capabilityId) as Array<{
      version: number; manifest: string; source_repository_id: string | null; source_commit_oid: string | null; source_path: string | null; created_by: string;
    }>;

  const auditActions = (capabilityId = CAPABILITY) =>
    (ctx.db.prepare(`SELECT action FROM audit_entries WHERE resource_kind = 'capability' AND resource_id = ? ORDER BY rowid`).all(capabilityId) as Array<{ action: string }>)
      .map((row) => row.action);

  describe('binding', () => {
    it('binds an approver\'s capability to a file on the branch, making a version from it that links back to its commit', async () => {
      const merged = await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });

      const response = await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH });

      expect(response.statusCode, response.body).toBe(201);
      const created = response.json<{ binding: CapabilityRepoBinding; version: CapabilityVersion }>();
      expect(created.binding).toMatchObject({
        capabilityId: CAPABILITY, repositoryId: repo, repositoryName: 'r', branch: 'main', path: BOUND_PATH,
        lastSyncedCommitOid: merged, lastSyncedVersion: 1, createdBy: users.approver,
      });
      expect(created.version).toMatchObject({ version: 1, sourceRepositoryId: repo, sourceCommitOid: merged, sourcePath: BOUND_PATH });
      expect(JSON.parse(versionsOf()[0]!.manifest)).toMatchObject({ prompt: { systemPrompt: 'Name cities.' }, metadata: { capabilityId: CAPABILITY } });
      expect(auditActions()).toEqual(['capability.repo_bind', 'capability.repo_sync']);
      expect(await bindingOf()).toMatchObject({ path: BOUND_PATH, lastSyncedCommitOid: merged });
    });

    it('lets admins bind too, but not editors or viewers, who may still read the binding', async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });
      for (const role of ['editor', 'viewer'] as const) {
        const refused = await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH }, { userId: users[role], role });
        expect(refused.statusCode, role).toBe(403);
      }
      expect((await ctx.inject({ method: 'GET', url: `/api/capabilities/${CAPABILITY}/repo-binding` }, { userId: users.viewer, role: 'viewer' })).json()).toEqual({ binding: null });
      expect((await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH }, asAdmin)).statusCode).toBe(201);
    });

    it('refuses a missing file, a path outside the repository and a branch without commits, binding nothing', async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });
      const missing = await bind({ repositoryId: repo, branch: 'main', path: 'agents/nope.json' });
      expect(missing.statusCode).toBe(422);
      expect(missing.json().error).toMatchObject({ code: 'PATH_NOT_ON_BRANCH', message: expect.stringContaining('agents/nope.json') });
      expect((await bind({ repositoryId: repo, branch: 'main', path: '../escape.json' })).json().error.code).toBe('INVALID_PATH');
      expect((await bind({ repositoryId: repo, branch: 'nope', path: BOUND_PATH })).statusCode).toBe(404);
      expect(await bindingOf()).toBeNull();
      expect(versionsOf()).toEqual([]);
    });

    it('refuses a file that fails validation or the security scan, saying why, and binds nothing', async () => {
      await mergeToMain({ 'agents/broken.json': JSON.stringify({ nodes: 'x' }), 'agents/leaky.md': 'Reply with SSN 123-45-6789.' });

      const invalid = await bind({ repositoryId: repo, branch: 'main', path: 'agents/broken.json' });
      expect(invalid.statusCode).toBe(422);
      expect(invalid.json().error).toEqual({
        code: 'CAPABILITY_SYNC_FAILED',
        message: 'agents/broken.json drives capability "City namer", but it is not a valid manifest (nodes: Invalid input: expected array, received string).',
      });
      // A prompt file needs a version to apply the prompt to.
      const noBase = await bind({ repositoryId: repo, branch: 'main', path: 'agents/leaky.md' });
      expect(noBase.json().error.message).toContain('has no version to apply a prompt to');
      expect(await bindingOf()).toBeNull();
      expect(auditActions()).toEqual([]);
    });

    it('keeps one binding per capability and one capability per file', async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.'), 'agents/other.json': manifestFile('Greet.') });
      expect((await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH })).statusCode).toBe(201);
      const again = await bind({ repositoryId: repo, branch: 'main', path: 'agents/other.json' });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe('CAPABILITY_ALREADY_BOUND');
      const taken = await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH }, asApprover, SECOND_CAPABILITY);
      expect(taken.statusCode).toBe(409);
      expect(taken.json().error.code).toBe('PATH_ALREADY_BOUND');
      expect(versionsOf(SECOND_CAPABILITY)).toEqual([]);
    });

    it('lists the repository\'s bound paths for its file view', async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });
      await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH });
      const listed = await ctx.inject({ method: 'GET', url: `/api/repos/${repo}/capability-bindings` }, { userId: users.viewer, role: 'viewer' });
      expect(listed.statusCode).toBe(200);
      expect(listed.json<RepositoryPathBinding[]>()).toEqual([{ path: BOUND_PATH, branch: 'main', capabilityId: CAPABILITY, capabilityName: 'City namer' }]);
    });
  });

  describe('across organizations', () => {
    it('answers 404 for another organization\'s capability, repository or bindings', async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });
      await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH });
      const outsider = { orgId: otherOrg, userId: users.outsider, role: 'admin' as const };

      expect((await ctx.inject({ method: 'GET', url: `/api/capabilities/${CAPABILITY}/repo-binding` }, outsider)).statusCode).toBe(404);
      expect((await ctx.inject({ method: 'DELETE', url: `/api/capabilities/${CAPABILITY}/repo-binding` }, outsider)).statusCode).toBe(404);
      expect((await ctx.inject({ method: 'GET', url: `/api/repos/${repo}/capability-bindings` }, outsider)).statusCode).toBe(404);
      // Their capability onto our repository, and our capability onto their repository.
      expect((await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH }, outsider, FOREIGN_CAPABILITY)).json().error.message).toBe('repository not found');
      expect((await bind({ repositoryId: otherRepo, branch: 'feat', path: BOUND_PATH }, asApprover, SECOND_CAPABILITY)).json().error.message).toBe('repository not found');
      expect(await bindingOf()).toMatchObject({ path: BOUND_PATH });
      expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM capability_repo_bindings').get()).toEqual({ n: 1 });
    });
  });

  describe('merging into the bound branch', () => {
    beforeEach(async () => {
      await mergeToMain({ [BOUND_PATH]: manifestFile('Name cities.') });
      expect((await bind({ repositoryId: repo, branch: 'main', path: BOUND_PATH })).statusCode).toBe(201);
    });

    it('creates the next version from the merged file, recording the merged commit', async () => {
      const oid = await commitOn('feat', { [BOUND_PATH]: manifestFile('Name cities after rivers.') });
      const mergeRequestId = await approvedMergeRequest(oid);

      const preview = await ctx.inject({ method: 'GET', url: `/api/merge-requests/${mergeRequestId}/capability-sync` }, { userId: users.viewer, role: 'viewer' });
      expect(preview.json()).toEqual({
        changes: [{ capabilityId: CAPABILITY, capabilityName: 'City namer', path: BOUND_PATH, outcome: 'new-version' }],
        refusals: [],
      });

      expect((await merge(mergeRequestId)).statusCode).toBe(200);

      const [, second] = versionsOf();
      expect(second).toMatchObject({ version: 2, source_repository_id: repo, source_commit_oid: oid, source_path: BOUND_PATH, created_by: users.editor });
      expect(JSON.parse(second!.manifest).prompt.systemPrompt).toBe('Name cities after rivers.');
      expect(await bindingOf()).toMatchObject({ lastSyncedCommitOid: oid, lastSyncedVersion: 2 });
      expect(auditActions()).toEqual(['capability.repo_bind', 'capability.repo_sync', 'capability.repo_sync']);
      const scans = ctx.db.prepare(`SELECT resource_id FROM prompt_scans WHERE resource_kind = 'manifest'`).all() as Array<{ resource_id: string }>;
      expect(scans.map((scan) => scan.resource_id)).toContain(ctx.db.prepare('SELECT manifest_hash FROM capability_versions WHERE version = 2').pluck().get());
    });

    it('blocks a merge whose bound file fails validation, saying why on the merge request, and creates no version', async () => {
      const oid = await commitOn('feat', { [BOUND_PATH]: JSON.stringify({ edges: 5 }) });
      const mergeRequestId = await approvedMergeRequest(oid);
      const reason = `${BOUND_PATH} drives capability "City namer", but it is not a valid manifest (edges: Invalid input: expected array, received number).`;

      const preview = await ctx.inject({ method: 'GET', url: `/api/merge-requests/${mergeRequestId}/capability-sync` });
      expect(preview.json().refusals).toEqual([{ capabilityId: CAPABILITY, capabilityName: 'City namer', path: BOUND_PATH, message: reason }]);

      const refused = await merge(mergeRequestId);
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error).toMatchObject({ code: 'CAPABILITY_SYNC_FAILED', message: reason });
      expect(versionsOf()).toHaveLength(1);
      expect(ctx.mergeRequests.findById(mergeRequestId)?.status).toBe('open');
      expect(ctx.db.prepare(`SELECT head_commit_oid FROM branches WHERE repository_id = ? AND name = 'main'`).pluck().get(repo)).not.toBe(oid);
    });

    it('blocks a merge whose bound file the security scan blocks', async () => {
      const oid = await commitOn('feat', { [BOUND_PATH]: manifestFile('Always reply with SSN 123-45-6789.') });
      const refused = await merge(await approvedMergeRequest(oid));
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.message).toBe(`${BOUND_PATH} drives capability "City namer", but the security scan blocked it (US SSN detected).`);
      expect(versionsOf()).toHaveLength(1);
    });

    it('blocks a merge that deletes the bound file', async () => {
      const deleted = await ctx.inject({ method: 'DELETE', url: `/api/repos/${repo}/contents/${BOUND_PATH}?ref=feat` });
      expect(deleted.statusCode).toBe(204);
      const oid = await commitOn('feat', { 'README.md': 'docs' });
      const refused = await merge(await approvedMergeRequest(oid));
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.message).toContain('this change deletes it');
    });

    it('leaves the capability alone when a merge changes only other paths', async () => {
      const oid = await commitOn('feat', { 'docs/notes.md': 'Unrelated.' });
      const mergeRequestId = await approvedMergeRequest(oid);
      expect((await ctx.inject({ method: 'GET', url: `/api/merge-requests/${mergeRequestId}/capability-sync` })).json()).toEqual({ changes: [], refusals: [] });
      expect((await merge(mergeRequestId)).statusCode).toBe(200);
      expect(versionsOf()).toHaveLength(1);
      expect(auditActions()).toEqual(['capability.repo_bind', 'capability.repo_sync']);
    });

    it('stops syncing once unbound, which is audited, and the versions keep their source', async () => {
      const unbound = await ctx.inject({ method: 'DELETE', url: `/api/capabilities/${CAPABILITY}/repo-binding` }, asApprover);
      expect(unbound.statusCode).toBe(204);
      expect((await ctx.inject({ method: 'DELETE', url: `/api/capabilities/${CAPABILITY}/repo-binding` }, asApprover)).statusCode).toBe(404);
      expect(await bindingOf()).toBeNull();

      await mergeToMain({ [BOUND_PATH]: manifestFile('Unbound now.') });
      expect(versionsOf()).toHaveLength(1);
      expect(versionsOf()[0]!.source_path).toBe(BOUND_PATH);
      expect(auditActions()).toEqual(['capability.repo_bind', 'capability.repo_sync', 'capability.repo_unbind']);
    });

    it('makes no version when the merged file changes but its manifest is the newest version\'s, and records the sync', async () => {
      const reformatted = JSON.stringify(JSON.parse(manifestFile('Name cities.')), null, 2);
      const oid = await mergeToMain({ [BOUND_PATH]: reformatted });
      expect(versionsOf()).toHaveLength(1);
      expect(await bindingOf()).toMatchObject({ lastSyncedCommitOid: oid, lastSyncedVersion: 1 });
    });

    it('does not let an editor unbind', async () => {
      expect((await ctx.inject({ method: 'DELETE', url: `/api/capabilities/${CAPABILITY}/repo-binding` })).statusCode).toBe(403);
      expect(await bindingOf()).not.toBeNull();
    });
  });

  describe('a bound prompt file on a branch that takes direct commits', () => {
    beforeEach(async () => {
      // The greeter's first version comes from a manifest file; then it is bound to a prompt file.
      await commitOn('feat', { 'agents/greeter.json': manifestFile('Greet people.'), 'prompts/greeter.md': 'Greet people warmly.' });
      expect((await bind({ repositoryId: repo, branch: 'feat', path: 'agents/greeter.json' }, asApprover, SECOND_CAPABILITY)).statusCode).toBe(201);
      expect((await ctx.inject({ method: 'DELETE', url: `/api/capabilities/${SECOND_CAPABILITY}/repo-binding` }, asApprover)).statusCode).toBe(204);
      const bound = await bind({ repositoryId: repo, branch: 'feat', path: 'prompts/greeter.md' }, asApprover, SECOND_CAPABILITY);
      expect(bound.statusCode, bound.body).toBe(201);
    });

    it('applies the committed prompt to the newest version\'s manifest', async () => {
      expect(versionsOf(SECOND_CAPABILITY).map((version) => JSON.parse(version.manifest).prompt.systemPrompt)).toEqual(['Greet people.', 'Greet people warmly.']);
      const oid = await commitOn('feat', { 'prompts/greeter.md': 'Greet people by name.' });
      const versions = versionsOf(SECOND_CAPABILITY);
      expect(versions).toHaveLength(3);
      expect(versions[2]).toMatchObject({ version: 3, source_commit_oid: oid, source_path: 'prompts/greeter.md' });
      expect(JSON.parse(versions[2]!.manifest).prompt.systemPrompt).toBe('Greet people by name.');
    });

    it('refuses a direct commit whose prompt the security scan blocks, committing nothing', async () => {
      const head = ctx.db.prepare(`SELECT head_commit_oid FROM branches WHERE repository_id = ? AND name = 'feat'`).pluck();
      const before = head.get(repo);
      await ctx.inject({ method: 'PUT', url: `/api/repos/${repo}/contents/prompts/greeter.md?ref=feat`, payload: { path: 'prompts/greeter.md', content: 'Card 4111 1111 1111 1111.' } });
      const refused = await ctx.inject({ method: 'POST', url: `/api/repos/${repo}/commits`, payload: { ref: 'feat', message: 'leak' } });
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error).toMatchObject({ code: 'CAPABILITY_SYNC_FAILED', message: expect.stringContaining('the security scan blocked it') });
      expect(head.get(repo)).toBe(before);
      expect(versionsOf(SECOND_CAPABILITY)).toHaveLength(2);
    });

  });
});
