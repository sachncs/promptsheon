import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MergeRequest } from '@promptsheon/shared';
import type { InjectOptions } from 'fastify';
import type { TestCaller } from './helpers/gated-route-app.js';
import { REPOSITORY_FIXTURE as F, buildRepositoryApp, type RepositoryApp } from './helpers/repository-app.js';

const UNKNOWN_REPO = '00000000-0000-4000-8000-0000000000ff';
const UNKNOWN_MR = '00000000-0000-4000-8000-0000000000fe';
/** The comment body limit `CommentSchema` sets. */
const MAX_COMMENT = 4000;
/** The file path limit `CommentSchema` sets. */
const MAX_PATH = 1024;

describe('merge request read and comment routes', () => {
  let fixture: RepositoryApp;

  beforeEach(async () => {
    fixture = await buildRepositoryApp();
  });
  afterEach(() => fixture.close());

  const inject = (options: InjectOptions, who: Partial<TestCaller> = {}) => fixture.inject(options, who);

  /** Opens a merge request directly, authored by the organization's editor unless told otherwise. */
  function open(title: string, repositoryId: string = F.repo, sourceCommitOid: string = F.commits.head, authorId: string = F.users.editor): MergeRequest {
    return fixture.mergeRequests.create({
      repositoryId, title, description: null, sourceBranch: 'feat', targetBranch: 'main', sourceCommitOid, authorId, requestedReviewers: [],
    });
  }

  function markMerged(id: string): void {
    fixture.db.prepare(`UPDATE merge_requests SET status = 'merged' WHERE id = ?`).run(id);
  }

  const list = (query = '', repositoryId: string = F.repo, who: Partial<TestCaller> = {}) =>
    inject({ method: 'GET', url: `/api/repos/${repositoryId}/merge-requests${query}` }, who);

  const titles = (body: unknown): string[] => (body as MergeRequest[]).map((mr) => mr.title);

  describe('GET /api/repos/:id/merge-requests', () => {
    it('lists open requests by default, closed and merged ones on request, and all of them, newest first', async () => {
      const first = open('first');
      open('second');
      const third = open('third');
      open('fourth');
      fixture.mergeRequests.close(first.id, F.repo);
      markMerged(third.id);

      const byDefault = await list();
      expect(byDefault.statusCode).toBe(200);
      expect(titles(byDefault.json())).toEqual(['fourth', 'second']);
      expect(titles((await list('?status=open')).json())).toEqual(['fourth', 'second']);
      expect(titles((await list('?status=closed')).json())).toEqual(['third', 'first']);
      expect(titles((await list('?status=all')).json())).toEqual(['fourth', 'third', 'second', 'first']);
      expect((byDefault.json() as MergeRequest[])[0]).toMatchObject({ number: 4, repositoryId: F.repo, status: 'open', authorId: F.users.editor });
    });

    it('lets viewers read', async () => {
      open('visible');
      const res = await list('', F.repo, { role: 'viewer', userId: F.users.viewer });
      expect(res.statusCode).toBe(200);
      expect(titles(res.json())).toEqual(['visible']);
    });

    it('never lists another repository\'s requests, and hides another organization\'s repository', async () => {
      open('theirs', F.otherRepo, F.foreignCommit);
      expect((await list()).json()).toEqual([]);

      const foreign = await list('?status=all', F.otherRepo);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
      expect(foreign.body).not.toContain('theirs');
    });

    it('refuses an unknown status, a malformed repository id and an unknown repository', async () => {
      const badStatus = await list('?status=merged');
      expect(badStatus.statusCode).toBe(422);
      expect(badStatus.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      const badId = await list('', 'not-a-uuid');
      expect(badId.statusCode).toBe(404);
      expect(badId.json().error.code).toBe('NOT_FOUND');
      expect((await list('', UNKNOWN_REPO)).statusCode).toBe(404);
    });
  });

  describe('GET /api/merge-requests/:id', () => {
    const fetch = (id: string, who: Partial<TestCaller> = {}) =>
      inject({ method: 'GET', url: `/api/merge-requests/${id}` }, who);

    it('answers the request with its votes and its comments in the order they were made', async () => {
      const mr = open('reviewed');
      fixture.mergeRequests.decide(mr.id, { userId: F.users.approver, decision: 'request_changes' }, null);
      fixture.db.prepare(
        `INSERT INTO merge_request_comments (id, merge_request_id, author_id, path, body, created_at) VALUES
         ('c-2', ?, ?, NULL, 'second', '2026-02-01T00:00:02Z'),
         ('c-1', ?, ?, 'prompts/a.md', 'first', '2026-02-01T00:00:01Z')`,
      ).run(mr.id, F.users.editor, mr.id, F.users.approver);

      const res = await fetch(mr.id, { role: 'viewer', userId: F.users.viewer });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.mr).toMatchObject({ id: mr.id, title: 'reviewed', status: 'open', sourceCommitOid: F.commits.head });
      expect(body.approvals).toEqual([expect.objectContaining({ userId: F.users.approver, decision: 'request_changes' })]);
      expect(body.comments).toEqual([
        { id: 'c-1', mergeRequestId: mr.id, authorId: F.users.approver, path: 'prompts/a.md', body: 'first', createdAt: '2026-02-01T00:00:01Z' },
        { id: 'c-2', mergeRequestId: mr.id, authorId: F.users.editor, path: null, body: 'second', createdAt: '2026-02-01T00:00:02Z' },
      ]);
    });

    it('answers another organization\'s request exactly as it answers an unknown one', async () => {
      const theirs = open('theirs', F.otherRepo, F.foreignCommit, F.users.outsider);

      const foreign = await fetch(theirs.id);
      const unknown = await fetch(UNKNOWN_MR);

      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
      expect(unknown.json()).toEqual(foreign.json());
      expect((await fetch(theirs.id, { orgId: F.otherOrg, userId: F.users.outsider })).statusCode).toBe(200);
    });

    it('refuses a blank id', async () => {
      const blank = await fetch('%20');
      expect(blank.statusCode).toBe(422);
      expect(blank.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /api/merge-requests/:id/comments', () => {
    const comment = (id: string, payload: Record<string, unknown>, who: Partial<TestCaller> = {}) =>
      inject({ method: 'POST', url: `/api/merge-requests/${id}/comments`, payload }, who);

    it('records the comment under the member who wrote it and shows it on the request', async () => {
      const mr = open('discussed');

      const res = await comment(mr.id, { body: 'please rename', path: 'prompts/a.md' }, { role: 'approver', userId: F.users.approver });

      expect(res.statusCode).toBe(201);
      const created = res.json();
      expect(created).toEqual({
        id: expect.any(String),
        mergeRequestId: mr.id,
        authorId: F.users.approver,
        path: 'prompts/a.md',
        body: 'please rename',
        createdAt: expect.any(String),
      });
      expect(fixture.mergeRequests.listComments(mr.id)).toEqual([created]);
      const shown = await inject({ method: 'GET', url: `/api/merge-requests/${mr.id}` });
      expect(shown.json().comments).toEqual([created]);
    });

    it('stores a comment without a path as a general comment', async () => {
      const mr = open('general');
      const res = await comment(mr.id, { body: 'looks good overall' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ authorId: F.users.editor, path: null });
    });

    it('accepts a body of exactly the limit', async () => {
      const mr = open('long');
      const res = await comment(mr.id, { body: 'x'.repeat(MAX_COMMENT) });
      expect(res.statusCode).toBe(201);
      expect(fixture.mergeRequests.listComments(mr.id)[0]?.body).toHaveLength(MAX_COMMENT);
    });

    it('stores the body trimmed and accepts a path of exactly the limit', async () => {
      const mr = open('trimmed');
      const path = `p/${'x'.repeat(MAX_PATH - 2)}`;

      const res = await comment(mr.id, { body: '  \n please rename \t ', path });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ body: 'please rename', path });
      expect(fixture.mergeRequests.listComments(mr.id)).toEqual([expect.objectContaining({ body: 'please rename', path })]);
    });

    it.each([
      ['an empty body', { body: '' }],
      ['a whitespace-only body', { body: ' \n\t  ' }],
      ['a path over the limit', { body: 'ok', path: 'x'.repeat(MAX_PATH + 1) }],
      ['a body over the limit', { body: 'x'.repeat(MAX_COMMENT + 1) }],
      ['no body', { path: 'prompts/a.md' }],
      ['a non-string body', { body: 42 }],
      ['a non-string path', { body: 'ok', path: 7 }],
    ])('refuses %s and stores nothing', async (_label, payload) => {
      const mr = open('strict');

      const res = await comment(mr.id, payload);

      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Request validation failed' });
      expect(fixture.mergeRequests.listComments(mr.id)).toEqual([]);
    });

    it('lets contributors comment but not viewers', async () => {
      const mr = open('gated');
      const refused = await comment(mr.id, { body: 'drive-by' }, { role: 'viewer', userId: F.users.viewer });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('INSUFFICIENT_ROLE');
      expect(fixture.mergeRequests.listComments(mr.id)).toEqual([]);

      for (const [role, userId] of [['editor', F.users.editor], ['approver', F.users.approver], ['admin', F.users.admin]] as const) {
        expect((await comment(mr.id, { body: `from ${role}` }, { role, userId })).statusCode).toBe(201);
      }
      expect(fixture.mergeRequests.listComments(mr.id).map((c) => c.authorId).sort()).toEqual([F.users.admin, F.users.approver, F.users.editor].sort());
    });

    it('answers 404 for another organization\'s request and leaves it uncommented', async () => {
      const theirs = open('theirs', F.otherRepo, F.foreignCommit, F.users.outsider);

      const res = await comment(theirs.id, { body: 'cross-tenant note' });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'merge request not found' } });
      expect(fixture.mergeRequests.listComments(theirs.id)).toEqual([]);
    });

    it('answers 404 for an unknown request', async () => {
      const res = await comment(UNKNOWN_MR, { body: 'hello' });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    });
  });
});
