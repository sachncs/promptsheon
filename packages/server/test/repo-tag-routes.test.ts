import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrivateKey, sign } from 'node:crypto';
import { generateEd25519KeyPair } from '../src/repos/signing-key.js';
import { signedMessage } from '../src/routes/signing.js';
import { AuditChain } from '../src/audit/chain.js';
import { lockStatementOnce } from './helpers/db-lock.js';
import type { InjectOptions } from 'fastify';
import type { TestCaller } from './helpers/gated-route-app.js';
import { REPOSITORY_FIXTURE as F, buildRepositoryApp, insertCommit, type RepositoryApp } from './helpers/repository-app.js';

const UNKNOWN_REPO = '00000000-0000-4000-8000-0000000000ff';

describe('tag and commit read routes', () => {
  let fixture: RepositoryApp;

  beforeEach(async () => {
    fixture = await buildRepositoryApp();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.close();
  });

  const inject = (options: InjectOptions, who: Partial<TestCaller> = {}) => fixture.inject(options, who);

  /** Inserts a tag directly, so a test controls when it was made. */
  function insertTag(repositoryId: string, name: string, commitOid: string, createdAt: string, message: string | null = null): void {
    fixture.db.prepare(
      `INSERT INTO tags (id, repository_id, name, commit_oid, message, tagger_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(`tag-${repositoryId}-${name}`, repositoryId, name, commitOid, message, F.users.editor, createdAt);
  }

  const tagNames = async (repositoryId = F.repo): Promise<string[]> => {
    const res = await inject({ method: 'GET', url: `/api/repos/${repositoryId}/tags` });
    return (res.json() as Array<{ name: string }>).map((tag) => tag.name);
  };

  describe('GET /api/repos/:id/tags', () => {
    it('lists the repository\'s tags, newest first', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z', 'first');
      insertTag(F.repo, 'v1.1.0', F.commits.head, '2026-03-01T00:00:00Z');

      const res = await inject({ method: 'GET', url: `/api/repos/${F.repo}/tags` }, { role: 'viewer', userId: F.users.viewer });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { id: `tag-${F.repo}-v1.1.0`, repositoryId: F.repo, name: 'v1.1.0', commitOid: F.commits.head, message: null, taggerId: F.users.editor, createdAt: '2026-03-01T00:00:00Z' },
        { id: `tag-${F.repo}-v1.0.0`, repositoryId: F.repo, name: 'v1.0.0', commitOid: F.commits.base, message: 'first', taggerId: F.users.editor, createdAt: '2026-02-01T00:00:00Z' },
      ]);
    });

    it('shows a tag made through the tag route under the member who made it', async () => {
      const created = await inject({ method: 'POST', url: `/api/repos/${F.repo}/tags`, payload: { name: 'v2.0.0', commitOid: F.commits.head } });
      expect(created.statusCode).toBe(201);

      const res = await inject({ method: 'GET', url: `/api/repos/${F.repo}/tags` });

      expect(res.json()).toEqual([expect.objectContaining({ name: 'v2.0.0', commitOid: F.commits.head, taggerId: F.users.editor })]);
    });

    it('never lists another repository\'s tags, and hides another organization\'s repository', async () => {
      insertTag(F.otherRepo, 'v9.9.9', F.foreignCommit, '2026-02-01T00:00:00Z');
      expect(await tagNames()).toEqual([]);

      const foreign = await inject({ method: 'GET', url: `/api/repos/${F.otherRepo}/tags` });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
      expect(foreign.body).not.toContain('v9.9.9');
    });

    it('refuses a malformed repository id and an unknown repository', async () => {
      const malformed = await inject({ method: 'GET', url: '/api/repos/not-a-uuid/tags' });
      expect(malformed.statusCode).toBe(422);
      expect(malformed.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      expect((await inject({ method: 'GET', url: `/api/repos/${UNKNOWN_REPO}/tags` })).statusCode).toBe(404);
    });
  });

  describe('DELETE /api/repos/:id/tags/:name', () => {
    const remove = (repositoryId: string, name: string, who: Partial<TestCaller> = {}) =>
      inject({ method: 'DELETE', url: `/api/repos/${repositoryId}/tags/${name}` }, who);

    it('removes only the named tag and leaves the commit it named in place', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');
      insertTag(F.repo, 'v1.1.0', F.commits.head, '2026-03-01T00:00:00Z');

      const res = await remove(F.repo, 'v1.0.0');

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(await tagNames()).toEqual(['v1.1.0']);
      expect(fixture.tags.findByName(F.repo, 'v1.0.0')).toBeNull();
      const commit = await inject({ method: 'GET', url: `/api/commits/${F.commits.base}` });
      expect(commit.statusCode).toBe(200);
    });

    it('answers 404 for a tag the repository does not have, including one already removed', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');
      expect((await remove(F.repo, 'v1.0.0')).statusCode).toBe(204);

      const again = await remove(F.repo, 'v1.0.0');

      expect(again.statusCode).toBe(404);
      expect(again.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'tag not found' } });
    });

    it('lets contributors untag but not viewers', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');
      const refused = await remove(F.repo, 'v1.0.0', { role: 'viewer', userId: F.users.viewer });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('INSUFFICIENT_ROLE');
      expect(await tagNames()).toEqual(['v1.0.0']);

      for (const [index, role] of (['editor', 'approver', 'admin'] as const).entries()) {
        const name = `v2.${index}.0`;
        insertTag(F.repo, name, F.commits.head, `2026-03-0${index + 1}T00:00:00Z`);
        expect((await remove(F.repo, name, { role })).statusCode).toBe(204);
      }
      expect(await tagNames()).toEqual(['v1.0.0']);
    });

    it('cannot remove another organization\'s tag, even one sharing a name with its own', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');
      insertTag(F.otherRepo, 'v1.0.0', F.foreignCommit, '2026-02-01T00:00:00Z');

      const foreign = await remove(F.otherRepo, 'v1.0.0');
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'repository not found' } });
      expect(fixture.tags.findByName(F.otherRepo, 'v1.0.0')).not.toBeNull();

      expect((await remove(F.repo, 'v1.0.0')).statusCode).toBe(204);
      expect(fixture.tags.findByName(F.otherRepo, 'v1.0.0')).not.toBeNull();
    });

    it('refuses a malformed repository id and an over-long tag name', async () => {
      const badRepo = await remove('not-a-uuid', 'v1.0.0');
      expect(badRepo.statusCode).toBe(422);
      expect(badRepo.json().error.code).toBe('VALIDATION_ERROR');
      // Fastify's 100-character path parameter limit answers before the 120-character schema bound.
      expect((await remove(F.repo, 'v'.repeat(121))).statusCode).toBe(414);
      expect((await remove(UNKNOWN_REPO, 'v1.0.0')).statusCode).toBe(404);
    });

    describe('in a repository that requires signed releases', () => {
      let privateKeyPem: string;
      let keyId: string;

      beforeEach(() => {
        fixture.db.prepare('UPDATE repositories SET require_signed_releases = 1 WHERE id = ?').run(F.repo);
        const pair = generateEd25519KeyPair();
        privateKeyPem = pair.privateKeyPem;
        keyId = fixture.signingKeys.create({ organizationId: F.org, label: 'release', publicKeyPem: pair.publicKeyPem, createdBy: F.users.approver }).id;
      });

      function signCommit(oid: string): void {
        const commit = fixture.commits.findByOid(oid);
        if (!commit) throw new Error(`commit ${oid} is not seeded`);
        const signedAt = '2026-02-01T00:00:00.000Z';
        const signature = sign(null, signedMessage({ commitOid: oid, ref: commit.ref, approverId: commit.authorId, timestamp: signedAt }), createPrivateKey(privateKeyPem)).toString('base64');
        fixture.commits.attachSignature(oid, signature, keyId, signedAt);
      }

      it('untags a signed release without touching the commit\'s signature, and a re-tag still needs a signed commit', async () => {
        signCommit(F.commits.head);
        const tagged = await inject({ method: 'POST', url: `/api/repos/${F.repo}/tags`, payload: { name: 'v1.0.0', commitOid: F.commits.head } });
        expect(tagged.statusCode).toBe(201);

        expect((await remove(F.repo, 'v1.0.0')).statusCode).toBe(204);

        expect(await tagNames()).toEqual([]);
        expect(fixture.commits.findByOid(F.commits.head)).toMatchObject({ signature: expect.any(String), signedKeyId: keyId });

        const retagUnsigned = await inject({ method: 'POST', url: `/api/repos/${F.repo}/tags`, payload: { name: 'v1.0.0', commitOid: F.commits.base } });
        expect(retagUnsigned.statusCode).toBe(422);
        expect(retagUnsigned.json().error.code).toBe('UNSIGNED_COMMIT');
        expect(await tagNames()).toEqual([]);
      });
    });
  });

  describe('tag audit', () => {
    /** The entries recording `action`, oldest first, with their details parsed. */
    function entriesOf(action: string) {
      const rows = fixture.db.prepare(
        `SELECT user_id AS userId, resource, resource_kind AS resourceKind, resource_id AS resourceId, organization_id AS organizationId, details
         FROM audit_entries WHERE action = ? ORDER BY rowid`,
      ).all(action) as Array<{ details: string } & Record<string, unknown>>;
      return rows.map((row) => ({ ...row, details: JSON.parse(row.details) as unknown }));
    }
    const create = (name: string, commitOid: string) =>
      inject({ method: 'POST', url: `/api/repos/${F.repo}/tags`, payload: { name, commitOid } });
    const remove = (name: string) => inject({ method: 'DELETE', url: `/api/repos/${F.repo}/tags/${name}` });

    it('records a tag made under its tagger, with its name and the commit it names', async () => {
      expect((await create('v1.0.0', F.commits.head)).statusCode).toBe(201);

      expect(entriesOf('repo.tag_create')).toEqual([{
        userId: F.users.editor,
        resource: 'repository',
        resourceKind: 'repository',
        resourceId: F.repo,
        organizationId: F.org,
        details: { name: 'v1.0.0', commitOid: F.commits.head },
      }]);
      expect(new AuditChain(fixture.db).verify()).toEqual({ valid: true });
    });

    it('records a removed tag under the member who removed it, with the commit it pointed to', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');

      expect((await remove('v1.0.0')).statusCode).toBe(204);

      expect(entriesOf('repo.tag_delete')).toEqual([{
        userId: F.users.editor,
        resource: 'repository',
        resourceKind: 'repository',
        resourceId: F.repo,
        organizationId: F.org,
        details: { name: 'v1.0.0', commitOid: F.commits.base },
      }]);
    });

    it('records nothing for a refused tag or a tag that is not there', async () => {
      expect((await create('v1.0.0', 'c'.repeat(64))).statusCode).toBe(404);
      expect((await remove('v9.9.9')).statusCode).toBe(404);
      expect(entriesOf('repo.tag_create')).toEqual([]);
      expect(entriesOf('repo.tag_delete')).toEqual([]);
    });

    it('keeps no new tag when its audit entry is refused', async () => {
      lockStatementOnce(fixture.db, 'INSERT INTO audit_entries');

      const res = await create('v1.0.0', F.commits.head);

      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(fixture.tags.findByName(F.repo, 'v1.0.0')).toBeNull();
      expect(entriesOf('repo.tag_create')).toEqual([]);
    });

    it('keeps the tag when the audit entry of its removal is refused', async () => {
      insertTag(F.repo, 'v1.0.0', F.commits.base, '2026-02-01T00:00:00Z');
      lockStatementOnce(fixture.db, 'INSERT INTO audit_entries');

      const res = await remove('v1.0.0');

      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(fixture.tags.findByName(F.repo, 'v1.0.0')).toMatchObject({ commitOid: F.commits.base });
      expect(entriesOf('repo.tag_delete')).toEqual([]);
    });
  });

  describe('GET /api/commits/:oid', () => {
    it('answers the organization\'s commit with its history links', async () => {
      const res = await inject({ method: 'GET', url: `/api/commits/${F.commits.head}` }, { role: 'viewer', userId: F.users.viewer });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        oid: F.commits.head,
        repositoryId: F.repo,
        ref: 'main',
        parents: [F.commits.base],
        authorId: 'system',
        message: 'seed',
      });
    });

    it('answers another organization\'s commit exactly as it answers an unknown one', async () => {
      const foreign = await inject({ method: 'GET', url: `/api/commits/${F.foreignCommit}` });
      const unknown = await inject({ method: 'GET', url: `/api/commits/${'c'.repeat(64)}` });

      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'commit not found' } });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual(foreign.json());

      const owner = await inject({ method: 'GET', url: `/api/commits/${F.foreignCommit}` }, { orgId: F.otherOrg, userId: F.users.outsider });
      expect(owner.statusCode).toBe(200);
      expect(owner.json().repositoryId).toBe(F.otherRepo);
    });

    it('refuses an over-long or blank oid', async () => {
      // Fastify's 100-character path parameter limit answers before the 200-character schema bound.
      expect((await inject({ method: 'GET', url: `/api/commits/${'a'.repeat(201)}` })).statusCode).toBe(414);
      const blank = await inject({ method: 'GET', url: '/api/commits/%20%20' });
      expect(blank.statusCode).toBe(422);
      expect(blank.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
    });

    it('serves a commit added after the fixture like any other', async () => {
      insertCommit(fixture.db, F.repo, 'd'.repeat(64), [F.commits.head], F.users.editor);
      const res = await inject({ method: 'GET', url: `/api/commits/${'d'.repeat(64)}` });
      expect(res.json()).toMatchObject({ oid: 'd'.repeat(64), parents: [F.commits.head], authorId: F.users.editor });
    });
  });
});
