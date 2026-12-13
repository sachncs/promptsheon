import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManifestRepo } from '../src/repos/manifest.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { VersionRepo } from '../src/repos/version.js';
import { registerVersionRoutes } from '../src/routes/version.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

/**
 * Behaviour of the capability-version read and delete routes the console
 * uses: tenant scoping, the access matrix's role rule, validation, and what
 * deleting a version a release still uses does.
 */
describe('capability version routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let versions: VersionRepo;
  let ours: SeededOrg;
  let theirs: SeededOrg;

  const version = (org: SeededOrg, number: number) => versions.createInOrg({
    capabilityId: org.capabilityId,
    version: number,
    manifest: `{"nodes":[],"edges":[],"v":${number}}`,
    manifestHash: `hash-${org.orgId}-${number}`,
    createdBy: 'author-1',
  }, org.orgId)!;

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    versions = new VersionRepo(db);
    app = await memberApp((instance) => registerVersionRoutes(instance, versions, new ManifestRepo(db)));
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /api/capability-versions', () => {
    it('pages the organization\'s versions, newest first, without another organization\'s', async () => {
      const first = version(ours, 1);
      const second = version(ours, 2);
      const foreign = version(theirs, 1);

      const response = await app.inject({ method: 'GET', url: '/api/capability-versions', headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ items: Array<{ id: string }>; total: number }>();
      expect(body.total).toBe(2);
      expect(body.items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
      expect(response.body).not.toContain(foreign.id);

      const paged = await app.inject({ method: 'GET', url: '/api/capability-versions?page=2&pageSize=1', headers: asMember(ours.orgId, 'viewer') });
      expect(paged.json()).toMatchObject({ total: 2, items: [expect.objectContaining({ capabilityId: ours.capabilityId })] });
    });

    it('filters by capability, highest version first, and lists nothing for another organization\'s capability', async () => {
      version(ours, 1);
      version(ours, 2);
      version(theirs, 7);

      const filtered = await app.inject({ method: 'GET', url: `/api/capability-versions?capabilityId=${ours.capabilityId}`, headers: asMember(ours.orgId, 'viewer') });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json<Array<{ version: number }>>().map((item) => item.version)).toEqual([2, 1]);

      const foreign = await app.inject({ method: 'GET', url: `/api/capability-versions?capabilityId=${theirs.capabilityId}`, headers: asMember(ours.orgId, 'admin') });
      expect(foreign.statusCode).toBe(200);
      expect(foreign.json()).toEqual([]);
    });

    it('rejects a capability id that is not a UUID and a page size past the limit', async () => {
      for (const query of ['capabilityId=not-a-uuid', 'pageSize=101', 'page=0']) {
        const response = await app.inject({ method: 'GET', url: `/api/capability-versions?${query}`, headers: asMember(ours.orgId, 'viewer') });
        expect(response.statusCode, query).toBe(422);
        expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      }
    });

    it('refuses a caller with no organization context', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/capability-versions' });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: 'MISSING_ORG_CONTEXT', message: expect.any(String) } });
    });
  });

  describe('GET /api/capability-versions/:id', () => {
    it('returns the version with its manifest to any member', async () => {
      const created = version(ours, 3);

      const response = await app.inject({ method: 'GET', url: `/api/capability-versions/${created.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: created.id,
        capabilityId: ours.capabilityId,
        version: 3,
        manifest: '{"nodes":[],"edges":[],"v":3}',
        manifestHash: `hash-${ours.orgId}-3`,
        createdBy: 'author-1',
      });
    });

    it('answers 404 for an unknown id and for another organization\'s version alike', async () => {
      const foreign = version(theirs, 1);
      for (const id of [foreign.id, 'no-such-version']) {
        const response = await app.inject({ method: 'GET', url: `/api/capability-versions/${id}`, headers: asMember(ours.orgId, 'admin') });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
    });

    it('rejects an id that is only whitespace', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/capability-versions/%20%20', headers: asMember(ours.orgId, 'viewer') });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('DELETE /api/capability-versions/:id', () => {
    const exists = (id: string) => db.prepare('SELECT 1 FROM capability_versions WHERE id = ?').get(id) !== undefined;

    it('deletes an unreferenced version for an editor', async () => {
      const created = version(ours, 1);

      const response = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${created.id}`, headers: asMember(ours.orgId, 'editor') });

      expect(response.statusCode).toBe(204);
      expect(exists(created.id)).toBe(false);
      const after = await app.inject({ method: 'GET', url: `/api/capability-versions/${created.id}`, headers: asMember(ours.orgId, 'editor') });
      expect(after.statusCode).toBe(404);
    });

    it('refuses a viewer, who may only read, and keeps the version', async () => {
      const created = version(ours, 1);

      const response = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${created.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
      expect(exists(created.id)).toBe(true);
    });

    it('leaves another organization\'s version in place, answering as for an id it does not have', async () => {
      const foreign = version(theirs, 1);

      const response = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${foreign.id}`, headers: asMember(ours.orgId, 'admin') });
      const unknown = await app.inject({ method: 'DELETE', url: '/api/capability-versions/no-such-version', headers: asMember(ours.orgId, 'admin') });

      expect(response.statusCode).toBe(unknown.statusCode);
      expect(exists(foreign.id)).toBe(true);
    });

    it('refuses to delete a version a release uses, keeping both the version and the release', async () => {
      const used = version(ours, 1);
      const release = new ReleaseRepo(db).createInOrg({
        capabilityId: ours.capabilityId,
        capabilityVersion: 1,
        capabilityVersionId: used.id,
        manifest: used.manifest,
        environment: 'prod',
      }, ours.orgId)!;

      const response = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${used.id}`, headers: asMember(ours.orgId, 'admin') });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: { code: 'VERSION_IN_USE', message: expect.stringContaining('release') } });
      expect(exists(used.id)).toBe(true);
      expect(db.prepare('SELECT id FROM releases WHERE id = ?').get(release.id)).toEqual({ id: release.id });
    });

    it('refuses to delete a version a release names only by its number', async () => {
      const used = version(ours, 2);
      new ReleaseRepo(db).createInOrg({
        capabilityId: ours.capabilityId,
        capabilityVersion: 2,
        capabilityVersionId: null,
        manifest: used.manifest,
        environment: 'dev',
      }, ours.orgId);
      const other = version(ours, 3);

      const response = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${used.id}`, headers: asMember(ours.orgId, 'editor') });
      expect(response.statusCode).toBe(409);
      expect(exists(used.id)).toBe(true);

      // A release of version 2 says nothing about version 3.
      const unrelated = await app.inject({ method: 'DELETE', url: `/api/capability-versions/${other.id}`, headers: asMember(ours.orgId, 'editor') });
      expect(unrelated.statusCode).toBe(204);
      expect(exists(other.id)).toBe(false);
    });
  });
});
