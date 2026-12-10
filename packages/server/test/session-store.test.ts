import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import { SessionStore } from '../src/sessions/store.js';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-1';

describe('SessionStore (in-memory)', () => {
  let store: SessionStore;
  beforeEach(() => {
    store = new SessionStore({});
  });

  it('creates a new session with empty state', async () => {
    const session = await store.create(ORG);
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(session.messages).toEqual([]);
    expect(session.appState).toEqual({});
  });

  it('retrieves created session', async () => {
    const created = await store.create(ORG);
    const fetched = store.get(created.sessionId, ORG);
    expect(fetched).toEqual(created);
  });

  it('appends messages to session', async () => {
    const session = await store.create(ORG);
    const messages = [
      { role: 'user' as const, content: [{ text: 'hello' }] },
      { role: 'assistant' as const, content: [{ text: 'hi' }] },
    ];
    const updated = await store.appendMessages(session.sessionId, ORG, messages);
    expect(updated).not.toBeNull();
    expect(updated!.messages).toHaveLength(2);
  });

  it('returns null for missing session', async () => {
    expect(store.get('nonexistent', ORG)).toBeNull();
    expect(await store.appendMessages('nonexistent', ORG, [])).toBeNull();
  });

  it('deletes session', async () => {
    const session = await store.create(ORG);
    const ok = await store.delete(session.sessionId, ORG);
    expect(ok).toBe(true);
    expect(store.get(session.sessionId, ORG)).toBeNull();
  });

  it('list returns all sessions', async () => {
    await store.create(ORG);
    await store.create(ORG);
    expect(store.list(ORG)).toHaveLength(2);
  });
});

describe('SessionStore (disk persistence)', () => {
  let store: SessionStore;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'session-test-'));
    store = new SessionStore({ storageDir: dir, persist: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists session to disk', async () => {
    const session = await store.create(ORG);
    const path = join(dir, `${session.sessionId}.json`);
    const { existsSync } = await import('node:fs');
    expect(existsSync(path)).toBe(true);
    const loaded = JSON.parse(readFileSync(path, 'utf-8')) as { sessionId: string; organizationId: string };
    expect(loaded.sessionId).toBe(session.sessionId);
    expect(loaded.organizationId).toBe(ORG);
  });

  it('loads existing sessions on init', async () => {
    const a = await store.create(ORG);
    await store.appendMessages(a.sessionId, ORG, [{ role: 'user' as const, content: [{ text: 'hi' }] }]);
    const store2 = new SessionStore({ storageDir: dir, persist: true });
    await store2.init();
    const loaded = store2.get(a.sessionId, ORG);
    expect(loaded).not.toBeNull();
    expect(loaded!.messages).toHaveLength(1);
  });

  /** Writes a session file as stored before sessions named their organization. */
  function writeLegacySession(sessionId: string): void {
    writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify({
      sessionId,
      messages: [{ role: 'user', content: [{ text: 'from before' }] }],
      appState: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }), 'utf-8');
  }

  it('assigns a session stored without an organization to the legacy owner and saves it', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001';
    writeLegacySession(sessionId);

    const adopting = new SessionStore({ storageDir: dir, persist: true, legacyOrganizationId: ORG });
    await adopting.init();

    expect(adopting.get(sessionId, ORG)?.messages).toHaveLength(1);
    expect(adopting.get(sessionId, 'org-2')).toBeNull();
    const stored = JSON.parse(readFileSync(join(dir, `${sessionId}.json`), 'utf-8')) as { organizationId: string };
    expect(stored.organizationId).toBe(ORG);
  });

  it('keeps a session stored without an organization invisible when there is no legacy owner', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000002';
    writeLegacySession(sessionId);

    const strict = new SessionStore({ storageDir: dir, persist: true });
    await strict.init();

    expect(strict.list(ORG)).toEqual([]);
  });

  it('skips stored sessions whose shape is invalid', async () => {
    writeFileSync(join(dir, 'broken.json'), JSON.stringify({ sessionId: 'x', organizationId: ORG, messages: 'nope' }), 'utf-8');

    const reloaded = new SessionStore({ storageDir: dir, persist: true });
    await reloaded.init();

    expect(reloaded.list(ORG)).toEqual([]);
  });
});

describe('POST /api/sessions', () => {
  let app: FastifyInstance;
  let store: SessionStore;
  beforeEach(async () => {
    store = new SessionStore({});
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.orgContext = testOrgContext(ORG);
    });
    registerSessionRoutes(app, { store });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('creates a session', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { sessionId: string };
    expect(body.sessionId).toBeTruthy();
  });

  it('GET /api/sessions/:id returns session', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).json() as { sessionId: string };
    const response = await app.inject({ method: 'GET', url: `/api/sessions/${created.sessionId}` });
    expect(response.statusCode).toBe(200);
  });

  it('rejects malformed session identifiers before lookup', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/sessions/nope' });
    expect(response.statusCode).toBe(422);
  });

  it('DELETE /api/sessions/:id removes session', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).json() as { sessionId: string };
    const response = await app.inject({ method: 'DELETE', url: `/api/sessions/${created.sessionId}` });
    expect(response.statusCode).toBe(204);
  });

  it('rejects malformed session creation and message payloads', async () => {
    const invalidCreate = await app.inject({ method: 'POST', url: '/api/sessions', payload: { capabilityVersionId: 'legacy' } });
    expect(invalidCreate.statusCode).toBe(422);

    const created = (await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).json() as { sessionId: string };
    const invalidMessages = await app.inject({
      method: 'POST',
      url: `/api/sessions/${created.sessionId}/messages`,
      payload: { messages: [{ role: 'user', content: [{ type: 'image' }] }] },
    });
    expect(invalidMessages.statusCode).toBe(422);
  });
});
