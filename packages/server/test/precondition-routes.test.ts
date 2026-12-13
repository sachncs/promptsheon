import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreconditionRepo } from '../src/repos/precondition.js';
import { registerPreconditionRoutes } from '../src/routes/precondition.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

/**
 * Behaviour of the precondition list, read, create and delete routes:
 * tenant scoping, the access matrix's role rule, validation and what each
 * write leaves in the database.
 */
describe('precondition routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let preconditions: PreconditionRepo;
  let ours: SeededOrg;
  let theirs: SeededOrg;

  const precondition = (org: SeededOrg, name: string) => preconditions.createInOrg({ capabilityId: org.capabilityId, name, command: `run ${name}` }, org.orgId)!;
  const stored = (id: string) => db.prepare('SELECT name, command, timeout_sec, enabled FROM preconditions WHERE id = ?').get(id);

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    preconditions = new PreconditionRepo(db);
    app = await memberApp((instance) => registerPreconditionRoutes(instance, preconditions));
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /api/preconditions', () => {
    it('lists a capability\'s preconditions in the order they were added', async () => {
      const lint = precondition(ours, 'lint');
      const test = precondition(ours, 'test');
      precondition(theirs, 'foreign');

      const response = await app.inject({ method: 'GET', url: `/api/preconditions?capabilityId=${ours.capabilityId}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        expect.objectContaining({ id: lint.id, capabilityId: ours.capabilityId, name: 'lint', command: 'run lint', enabled: true }),
        expect.objectContaining({ id: test.id, name: 'test' }),
      ]);
    });

    it('lists nothing for another organization\'s capability, or when no capability is named', async () => {
      precondition(theirs, 'foreign');
      precondition(ours, 'ours');

      const foreign = await app.inject({ method: 'GET', url: `/api/preconditions?capabilityId=${theirs.capabilityId}`, headers: asMember(ours.orgId, 'admin') });
      const unnamed = await app.inject({ method: 'GET', url: '/api/preconditions', headers: asMember(ours.orgId, 'admin') });

      expect(foreign.json()).toEqual([]);
      expect(unnamed.statusCode).toBe(200);
      expect(unnamed.json()).toEqual([]);
    });

    it('rejects an empty capability id', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/preconditions?capabilityId=', headers: asMember(ours.orgId, 'viewer') });
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
    });

    it('refuses a caller with no organization context', async () => {
      const response = await app.inject({ method: 'GET', url: `/api/preconditions?capabilityId=${ours.capabilityId}` });
      expect(response.statusCode).toBe(401);
    });
  });

  describe('GET /api/preconditions/:id', () => {
    it('returns the precondition, its enabled flag a boolean', async () => {
      const created = preconditions.createInOrg({ capabilityId: ours.capabilityId, name: 'lint', command: 'eslint .', timeoutSec: 45, enabled: false }, ours.orgId)!;

      const response = await app.inject({ method: 'GET', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: created.id, capabilityId: ours.capabilityId, name: 'lint', command: 'eslint .', timeoutSec: 45, enabled: false });
    });

    it('answers 404 for an unknown id and for another organization\'s precondition alike', async () => {
      const foreign = precondition(theirs, 'foreign');
      for (const id of [foreign.id, 'no-such-precondition']) {
        const response = await app.inject({ method: 'GET', url: `/api/preconditions/${id}`, headers: asMember(ours.orgId, 'admin') });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
    });

    it('rejects an id that is only whitespace', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/preconditions/%20', headers: asMember(ours.orgId, 'viewer') });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /api/preconditions', () => {
    it('creates an enabled precondition with the default timeout for an editor', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/preconditions',
        headers: asMember(ours.orgId, 'editor'),
        payload: { capabilityId: ours.capabilityId, name: 'typecheck', command: 'tsc --noEmit' },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json<{ id: string }>();
      expect(body).toMatchObject({ capabilityId: ours.capabilityId, name: 'typecheck', command: 'tsc --noEmit', timeoutSec: 60, enabled: true });
      expect(stored(body.id)).toEqual({ name: 'typecheck', command: 'tsc --noEmit', timeout_sec: 60, enabled: 1 });
    });

    it('keeps an explicit timeout and a disabled flag', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/preconditions',
        headers: asMember(ours.orgId, 'approver'),
        payload: { capabilityId: ours.capabilityId, name: 'slow', command: 'make check', timeoutSec: 600, enabled: false },
      });

      expect(response.statusCode).toBe(201);
      expect(stored(response.json<{ id: string }>().id)).toEqual({ name: 'slow', command: 'make check', timeout_sec: 600, enabled: 0 });
    });

    it('rejects an invalid body without writing anything', async () => {
      const invalid = [
        { name: 'no capability', command: 'x' },
        { capabilityId: 'not-a-uuid', name: 'n', command: 'x' },
        { capabilityId: ours.capabilityId, name: '', command: 'x' },
        { capabilityId: ours.capabilityId, name: 'n', command: '' },
        { capabilityId: ours.capabilityId, name: 'n', command: 'x', timeoutSec: 0 },
        { capabilityId: ours.capabilityId, name: 'n', command: 'x', timeoutSec: 3601 },
      ];
      for (const payload of invalid) {
        const response = await app.inject({ method: 'POST', url: '/api/preconditions', headers: asMember(ours.orgId, 'editor'), payload });
        expect(response.statusCode, JSON.stringify(payload)).toBe(422);
        expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      }
      expect(db.prepare('SELECT COUNT(*) AS count FROM preconditions').get()).toEqual({ count: 0 });
    });

    it('answers 404 for another organization\'s capability and writes nothing', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/preconditions',
        headers: asMember(ours.orgId, 'admin'),
        payload: { capabilityId: theirs.capabilityId, name: 'sneak', command: 'curl evil' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
      expect(preconditions.findByCapabilityId(theirs.capabilityId)).toEqual([]);
    });

    it('refuses a viewer', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/preconditions',
        headers: asMember(ours.orgId, 'viewer'),
        payload: { capabilityId: ours.capabilityId, name: 'n', command: 'x' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
      expect(db.prepare('SELECT COUNT(*) AS count FROM preconditions').get()).toEqual({ count: 0 });
    });
  });

  describe('DELETE /api/preconditions/:id', () => {
    it('deletes the precondition for an editor', async () => {
      const created = precondition(ours, 'lint');

      const response = await app.inject({ method: 'DELETE', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'editor') });

      expect(response.statusCode).toBe(204);
      expect(stored(created.id)).toBeUndefined();
      const after = await app.inject({ method: 'GET', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'editor') });
      expect(after.statusCode).toBe(404);
    });

    it('refuses a viewer and keeps the precondition', async () => {
      const created = precondition(ours, 'lint');

      const response = await app.inject({ method: 'DELETE', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(403);
      expect(stored(created.id)).toBeDefined();
    });

    it('leaves another organization\'s precondition in place, answering as for an id it does not have', async () => {
      const foreign = precondition(theirs, 'foreign');

      const response = await app.inject({ method: 'DELETE', url: `/api/preconditions/${foreign.id}`, headers: asMember(ours.orgId, 'admin') });
      const unknown = await app.inject({ method: 'DELETE', url: '/api/preconditions/no-such-precondition', headers: asMember(ours.orgId, 'admin') });

      expect(response.statusCode).toBe(204);
      expect(unknown.statusCode).toBe(204);
      expect(stored(foreign.id)).toBeDefined();
    });
  });
});
