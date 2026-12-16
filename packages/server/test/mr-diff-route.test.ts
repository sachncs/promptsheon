import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MergeRequestDiffSchema, type MergeRequestDiff } from '@promptsheon/shared';
import { RepoStore } from '../src/repos/repo-store.js';
import { diffTrees } from '../src/application/merge-request-diff.js';
import { buildRepositoryApp, REPOSITORY_FIXTURE, type RepositoryApp } from './helpers/repository-app.js';

const { repo, otherOrg, users } = REPOSITORY_FIXTURE;

/**
 * A reviewer must see what a merge request changes before approving it. The
 * diff compares the reviewed source commit's files with the files of the
 * target it merges onto: the target's head while open, and the head the
 * target had just before the merge once merged.
 */
describe('GET /api/merge-requests/:id/diff', () => {
  let fixture: RepositoryApp;
  let store: RepoStore;

  beforeEach(async () => {
    fixture = await buildRepositoryApp();
    store = new RepoStore(fixture.db);
  });

  afterEach(async () => {
    await fixture.close();
  });

  async function branch(name: string, fromBranch: string): Promise<void> {
    const res = await fixture.inject({ method: 'POST', url: `/api/repos/${repo}/branches`, payload: { name, fromBranch } });
    expect(res.statusCode).toBe(201);
  }

  async function commit(ref: string, files: Record<string, string | Buffer | null>): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) store.deleteFile(repo, ref, path);
      else store.putFile(repo, ref, path, content);
    }
    const res = await fixture.inject({ method: 'POST', url: `/api/repos/${repo}/commits`, payload: { ref, message: `change on ${ref}` } });
    expect(res.statusCode).toBe(201);
    return (res.json() as { oid: string }).oid;
  }

  async function open(source: string, sourceCommitOid: string): Promise<string> {
    const res = await fixture.inject({
      method: 'POST', url: `/api/repos/${repo}/merge-requests`,
      payload: { title: `${source} into main`, sourceBranch: source, targetBranch: 'main', sourceCommitOid },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { id: string }).id;
  }

  async function approveAndMerge(mrId: string): Promise<void> {
    const voted = await fixture.inject({ method: 'POST', url: `/api/merge-requests/${mrId}/decisions`, payload: { decision: 'approve' } }, { userId: users.approver, role: 'approver' });
    expect(voted.statusCode).toBe(200);
    const merged = await fixture.inject({ method: 'POST', url: `/api/merge-requests/${mrId}/merge`, payload: {} });
    expect(merged.statusCode).toBe(200);
  }

  async function diffOf(mrId: string, who: Parameters<RepositoryApp['inject']>[1] = { userId: users.viewer, role: 'viewer' }): Promise<MergeRequestDiff> {
    const res = await fixture.inject({ method: 'GET', url: `/api/merge-requests/${mrId}/diff` }, who);
    expect(res.statusCode).toBe(200);
    return MergeRequestDiffSchema.parse(res.json());
  }

  /** Puts `files` on main through a reviewed merge, as main only moves by merge. */
  async function seedMain(files: Record<string, string>): Promise<string> {
    await branch('seed', 'main');
    const oid = await commit('seed', files);
    await approveAndMerge(await open('seed', oid));
    return oid;
  }

  it("shows a reviewer, even a viewer, the change's files as line hunks against the target's head", async () => {
    const mainHead = await seedMain({ 'prompts/city-namer.md': 'Name the city.\nBe brief.\n', 'README.md': 'docs\n' });
    await branch('change/capital-only', 'main');
    const changed = await commit('change/capital-only', {
      'prompts/city-namer.md': 'Name the capital only.\nBe brief.\n',
      'prompts/new.md': 'new prompt\n',
      'README.md': null,
    });
    const mrId = await open('change/capital-only', changed);

    const diff = await diffOf(mrId);
    expect(diff.base).toMatchObject({ ref: 'main', commitOid: mainHead });
    expect(diff.head.commitOid).toBe(changed);
    expect(diff.truncated).toBe(false);
    expect(diff.files.map((file) => [file.path, file.status])).toEqual([
      ['README.md', 'deleted'],
      ['prompts/city-namer.md', 'modified'],
      ['prompts/new.md', 'added'],
    ]);
    const modified = diff.files.find((file) => file.path === 'prompts/city-namer.md');
    expect(modified?.content).toEqual({
      kind: 'text',
      additions: 1,
      deletions: 1,
      hunks: [{
        oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
        lines: [
          { kind: 'remove', text: 'Name the city.', oldLine: 1, newLine: null },
          { kind: 'add', text: 'Name the capital only.', oldLine: null, newLine: 1 },
          { kind: 'context', text: 'Be brief.', oldLine: 2, newLine: 2 },
        ],
      }],
    });
    expect(diff.files.find((file) => file.path === 'README.md')?.content).toMatchObject({ kind: 'text', additions: 0, deletions: 1 });
  });

  it('keeps showing the merged change after the merge moves the target onto it', async () => {
    await seedMain({ 'a.md': 'one\n' });
    await branch('feat2', 'main');
    const changed = await commit('feat2', { 'a.md': 'two\n' });
    const mrId = await open('feat2', changed);
    const before = await diffOf(mrId);
    await approveAndMerge(mrId);
    const after = await diffOf(mrId);
    expect(after.files).toEqual(before.files);
    expect(after.base).toMatchObject({ ref: 'main', commitOid: null, treeOid: before.base.treeOid });
  });

  it('answers 409 for a request merged before its base was recorded, rather than an empty diff', async () => {
    await seedMain({ 'a.md': 'one\n' });
    await branch('feat2', 'main');
    const mrId = await open('feat2', await commit('feat2', { 'a.md': 'two\n' }));
    await approveAndMerge(mrId);
    fixture.db.prepare('UPDATE merge_requests SET merge_base_tree_oid = NULL WHERE id = ?').run(mrId);
    const res = await fixture.inject({ method: 'GET', url: `/api/merge-requests/${mrId}/diff` });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'MERGE_BASE_UNAVAILABLE', message: expect.any(String) } });
  });

  it('marks binary files and leaves their bytes out', async () => {
    await branch('bin', 'main');
    const oid = await commit('bin', { 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]) });
    const diff = await diffOf(await open('bin', oid));
    expect(diff.files).toEqual([
      expect.objectContaining({ path: 'logo.png', status: 'added', newSize: 6, content: { kind: 'binary' } }),
    ]);
  });

  it("answers another organization's request exactly as an unknown one", async () => {
    await branch('feat2', 'main');
    const mrId = await open('feat2', await commit('feat2', { 'a.md': 'x\n' }));
    for (const id of [mrId, '00000000-0000-4000-8000-00000000ffff']) {
      const res = await fixture.inject({ method: 'GET', url: `/api/merge-requests/${id}/diff` }, { orgId: otherOrg, userId: users.outsider, role: 'admin' });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
    }
  });
});

describe('diffTrees bounds', () => {
  const blobs: Record<string, Buffer> = {
    small: Buffer.from('a\n'),
    small2: Buffer.from('b\n'),
    big: Buffer.from('x'.repeat(100)),
    latin1: Buffer.from([0x63, 0x61, 0x66, 0xe9]),
    nul: Buffer.from('header\u0000payload\n', 'utf8'),
  };
  const read = (oid: string, maxBytes: number) => {
    const content = blobs[oid];
    return content ? { size: content.length, content: content.length <= maxBytes ? content : null } : null;
  };
  const limits = { maxFiles: 10, maxFileBytes: 50, maxTotalBytes: 1000 };

  it('reports a file over the per-file limit as too large without reading its bytes', () => {
    const { files } = diffTrees({}, { 'big.txt': 'big' }, read, limits);
    expect(files[0]).toMatchObject({ newSize: 100, content: { kind: 'too_large' } });
  });

  it('stops diffing once the total byte budget is spent', () => {
    const { files } = diffTrees({}, { 'a.md': 'small', 'b.md': 'small2' }, read, { ...limits, maxTotalBytes: 3 });
    expect(files.map((file) => file.content.kind)).toEqual(['text', 'too_large']);
  });

  it('lists at most maxFiles files and says the list is truncated', () => {
    const { files, truncated } = diffTrees({}, { 'a.md': 'small', 'b.md': 'small2' }, read, { ...limits, maxFiles: 1 });
    expect(files.map((file) => file.path)).toEqual(['a.md']);
    expect(truncated).toBe(true);
  });

  it('treats content that is not UTF-8 as binary', () => {
    const { files } = diffTrees({}, { 'cafe.txt': 'latin1' }, read, limits);
    expect(files[0]?.content).toEqual({ kind: 'binary' });
  });

  it('treats valid UTF-8 holding a NUL byte as binary, as Git does', () => {
    const { files } = diffTrees({}, { 'data.bin': 'nul' }, read, limits);
    expect(files[0]?.content).toEqual({ kind: 'binary' });
  });

  it('refuses a tree naming a blob the store does not have', () => {
    expect(() => diffTrees({}, { 'gone.md': 'missing' }, read, limits)).toThrow('missing from the store');
  });
});
