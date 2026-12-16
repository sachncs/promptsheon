import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import type { OrgRole } from '@promptsheon/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditChain } from '../src/audit/chain.js';
import { ExecutableAllowList } from '../src/preconditions/executables.js';
import { PreconditionRepo } from '../src/repos/precondition.js';
import { registerPreconditionRoutes } from '../src/routes/precondition.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

/** The one program these tests' operator allows. */
const ALLOWED = '/usr/bin/true';

/**
 * Behaviour of the precondition routes: tenant scoping, admin-only writes,
 * command lines split into argv once at write time, the operator's allow-list
 * of programs, and the audit entry every write leaves.
 */
describe('precondition routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let preconditions: PreconditionRepo;
  let ours: SeededOrg;
  let theirs: SeededOrg;

  const precondition = (org: SeededOrg, name: string, enabled = true) =>
    preconditions.createInOrg({ capabilityId: org.capabilityId, name, argv: [ALLOWED, name], enabled }, org.orgId)!;
  const stored = (id: string) => db.prepare('SELECT name, command, argv, timeout_sec, enabled FROM preconditions WHERE id = ?').get(id);
  const auditActions = () => (db.prepare(`SELECT action, details, organization_id FROM audit_entries WHERE action LIKE 'precondition.%' ORDER BY rowid`).all() as Array<{ action: string; details: string; organization_id: string }>);
  const count = () => (db.prepare('SELECT COUNT(*) AS count FROM preconditions').get() as { count: number }).count;
  const post = (role: OrgRole, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/preconditions', headers: asMember(ours.orgId, role), payload: { capabilityId: ours.capabilityId, ...payload } });
  const put = (id: string, role: OrgRole, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: `/api/preconditions/${id}`, headers: asMember(ours.orgId, role), payload });

  async function startApp(executables: string[]): Promise<void> {
    await app?.close();
    const auditChain = new AuditChain(db);
    app = await memberApp((instance) => registerPreconditionRoutes(instance, { repo: preconditions, auditChain, executables: ExecutableAllowList.of(executables) }));
  }

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    preconditions = new PreconditionRepo(db);
    await startApp([ALLOWED]);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /api/preconditions', () => {
    it('lists a capability\'s preconditions in the order they were added, with argv and no last check yet', async () => {
      const lint = precondition(ours, 'lint');
      const test = precondition(ours, 'test');
      precondition(theirs, 'foreign');

      const response = await app.inject({ method: 'GET', url: `/api/preconditions?capabilityId=${ours.capabilityId}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        expect.objectContaining({ id: lint.id, capabilityId: ours.capabilityId, name: 'lint', argv: [ALLOWED, 'lint'], command: `${ALLOWED} lint`, enabled: true, lastCheck: null }),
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
      const created = preconditions.createInOrg({ capabilityId: ours.capabilityId, name: 'lint', argv: ['/usr/bin/env', 'x y'], timeoutSec: 45, enabled: false }, ours.orgId)!;

      const response = await app.inject({ method: 'GET', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: created.id, name: 'lint', argv: ['/usr/bin/env', 'x y'], command: `/usr/bin/env 'x y'`, timeoutSec: 45, enabled: false });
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
    it('creates an enabled precondition from an argv for an admin, with the default timeout, and audits it', async () => {
      const response = await post('admin', { name: 'ready', argv: [ALLOWED, '; rm -rf /', '$(id)'] });

      expect(response.statusCode).toBe(201);
      const body = response.json<{ id: string }>();
      expect(body).toMatchObject({ name: 'ready', argv: [ALLOWED, '; rm -rf /', '$(id)'], timeoutSec: 60, enabled: true });
      expect(stored(body.id)).toEqual({ name: 'ready', command: `${ALLOWED} '; rm -rf /' '$(id)'`, argv: JSON.stringify([ALLOWED, '; rm -rf /', '$(id)']), timeout_sec: 60, enabled: 1 });
      const [entry, ...rest] = auditActions();
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({ action: 'precondition.create', organization_id: ours.orgId });
      expect(JSON.parse(entry!.details)).toEqual({ id: body.id, capabilityId: ours.capabilityId, name: 'ready', argv: [ALLOWED, '; rm -rf /', '$(id)'], timeoutSec: 60, enabled: true });
    });

    it('splits a command line into its argv once, when written', async () => {
      const response = await post('admin', { name: 'quoted', command: `${ALLOWED} 'two words' "it's" a\\ b` });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ argv: [ALLOWED, 'two words', "it's", 'a b'] });
    });

    it('refuses a command line that needs a shell, writing nothing', async () => {
      for (const command of [`${ALLOWED}; rm -rf /`, `${ALLOWED} $(id)`, `${ALLOWED} | cat`, `${ALLOWED} "$HOME"`, `${ALLOWED} 'open`]) {
        const response = await post('admin', { name: 'shell', command });
        expect(response.statusCode, command).toBe(422);
        expect(response.json().error.code).toBe('INVALID_COMMAND');
      }
      expect(count()).toBe(0);
      expect(auditActions()).toEqual([]);
    });

    it('refuses an enabled precondition whose program the operator did not allow, but keeps a disabled one', async () => {
      const refused = await post('admin', { name: 'curl', argv: ['/usr/bin/curl', 'https://example.com'] });
      const bareName = await post('admin', { name: 'true', argv: ['true'] });
      const disabled = await post('admin', { name: 'curl', argv: ['/usr/bin/curl'], enabled: false });

      expect(refused.statusCode).toBe(422);
      expect(refused.json().error).toMatchObject({ code: 'EXECUTABLE_NOT_ALLOWED', message: expect.stringContaining('PROMPTSHEON_PRECONDITION_EXECUTABLES') });
      expect(bareName.statusCode).toBe(422);
      expect(disabled.statusCode).toBe(201);
      expect(count()).toBe(1);
    });

    it('refuses every enabled precondition while the operator has allowed no program', async () => {
      await startApp([]);

      const response = await post('admin', { name: 'ready', argv: [ALLOWED] });

      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({ code: 'EXECUTABLE_NOT_ALLOWED', message: expect.stringContaining('runs no precondition commands') });
      expect(count()).toBe(0);
    });

    it('rejects an invalid body without writing anything', async () => {
      const invalid = [
        { name: 'no command' },
        { name: 'both', argv: [ALLOWED], command: ALLOWED },
        { name: 'empty argv', argv: [] },
        { name: '', argv: [ALLOWED] },
        { name: 'n', command: '' },
        { name: 'n', argv: [ALLOWED], timeoutSec: 0 },
        { name: 'n', argv: [ALLOWED], timeoutSec: 3601 },
      ];
      for (const payload of invalid) {
        const response = await post('admin', payload);
        expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      }
      const noCapability = await app.inject({ method: 'POST', url: '/api/preconditions', headers: asMember(ours.orgId, 'admin'), payload: { name: 'n', argv: [ALLOWED] } });
      expect(noCapability.statusCode).toBe(422);
      expect(count()).toBe(0);
    });

    it('answers 404 for another organization\'s capability and writes nothing', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/preconditions',
        headers: asMember(ours.orgId, 'admin'),
        payload: { capabilityId: theirs.capabilityId, name: 'sneak', argv: [ALLOWED] },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
      expect(count()).toBe(0);
      expect(auditActions()).toEqual([]);
    });

    it('refuses every role but admin, writing nothing', async () => {
      for (const role of ['viewer', 'editor', 'approver'] as const) {
        const response = await post(role, { name: 'n', argv: [ALLOWED] });
        expect(response.statusCode, role).toBe(403);
        expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
      }
      expect(count()).toBe(0);
      expect(auditActions()).toEqual([]);
    });
  });

  describe('PUT /api/preconditions/:id', () => {
    it('changes the timeout and switches it off for an admin, auditing before and after', async () => {
      const created = precondition(ours, 'lint');

      const response = await put(created.id, 'admin', { enabled: false, timeoutSec: 90 });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ enabled: false, timeoutSec: 90, argv: [ALLOWED, 'lint'] });
      const [entry] = auditActions();
      expect(entry?.action).toBe('precondition.update');
      expect(JSON.parse(entry!.details)).toMatchObject({ before: { enabled: true, timeoutSec: 60 }, after: { enabled: false, timeoutSec: 90 } });
    });

    it('replaces the argv from a command line', async () => {
      const created = precondition(ours, 'lint');

      const response = await put(created.id, 'admin', { command: `${ALLOWED} --quiet` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ name: 'lint', argv: [ALLOWED, '--quiet'], command: `${ALLOWED} --quiet` });
    });

    it('refuses enabling a precondition whose program the operator did not allow, changing nothing', async () => {
      const created = preconditions.createInOrg({ capabilityId: ours.capabilityId, name: 'curl', argv: ['/usr/bin/curl'], enabled: false }, ours.orgId)!;

      const response = await put(created.id, 'admin', { enabled: true });

      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('EXECUTABLE_NOT_ALLOWED');
      expect(stored(created.id)).toMatchObject({ enabled: 0 });
      expect(auditActions()).toEqual([]);
    });

    it('refuses enabling a precondition left with no argv until it is given one', async () => {
      const created = precondition(ours, 'legacy', false);
      db.prepare(`UPDATE preconditions SET argv = '[]', command = 'a | b' WHERE id = ?`).run(created.id);

      const refused = await put(created.id, 'admin', { enabled: true });
      const fixed = await put(created.id, 'admin', { enabled: true, argv: [ALLOWED] });

      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.code).toBe('INVALID_COMMAND');
      expect(fixed.statusCode).toBe(200);
      expect(fixed.json()).toMatchObject({ enabled: true, argv: [ALLOWED] });
    });

    it('rejects an out-of-range timeout and both command forms at once', async () => {
      const created = precondition(ours, 'lint');
      expect((await put(created.id, 'admin', { timeoutSec: 99999 })).statusCode).toBe(422);
      expect((await put(created.id, 'admin', { argv: [ALLOWED], command: ALLOWED })).statusCode).toBe(422);
    });

    it('answers 404 for an unknown id and another organization\'s precondition, auditing nothing', async () => {
      const foreign = precondition(theirs, 'foreign');
      for (const id of [foreign.id, 'unknown-id']) {
        expect((await put(id, 'admin', { enabled: false })).statusCode).toBe(404);
      }
      expect(stored(foreign.id)).toMatchObject({ enabled: 1 });
      expect(auditActions()).toEqual([]);
    });

    it('refuses an editor, so only an admin may switch a precondition on or off', async () => {
      const created = precondition(ours, 'lint');

      const response = await put(created.id, 'editor', { enabled: false });

      expect(response.statusCode).toBe(403);
      expect(stored(created.id)).toMatchObject({ enabled: 1 });
    });
  });

  describe('DELETE /api/preconditions/:id', () => {
    it('deletes the precondition for an admin and audits what it ran', async () => {
      const created = precondition(ours, 'lint');

      const response = await app.inject({ method: 'DELETE', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'admin') });

      expect(response.statusCode).toBe(204);
      expect(stored(created.id)).toBeUndefined();
      const [entry] = auditActions();
      expect(entry?.action).toBe('precondition.delete');
      expect(JSON.parse(entry!.details)).toMatchObject({ id: created.id, argv: [ALLOWED, 'lint'] });
    });

    it('refuses an editor and keeps the precondition', async () => {
      const created = precondition(ours, 'lint');

      const response = await app.inject({ method: 'DELETE', url: `/api/preconditions/${created.id}`, headers: asMember(ours.orgId, 'editor') });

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
      expect(auditActions()).toEqual([]);
    });
  });
});
