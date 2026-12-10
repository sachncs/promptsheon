import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { SessionStore } from '../src/sessions/store.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { testOrgContext } from './helpers/org-context.js';

const asA = testOrgContext('org-a', 'editor', 'user-a');
const asB = testOrgContext('org-b', 'editor', 'user-b');
const MESSAGE = { messages: [{ role: 'user', content: [{ text: 'secret plan' }] }] };

describe('sessions across organizations', () => {
  let app: FastifyInstance;
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerSessionRoutes(app, { store: new SessionStore({}) });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
  });

  async function createAsA(): Promise<string> {
    caller = asA;
    const response = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    expect(response.statusCode).toBe(201);
    return (response.json() as { sessionId: string }).sessionId;
  }

  it('does not let another organization read, append to or delete a session', async () => {
    const id = await createAsA();
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: MESSAGE });
    caller = asB;
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: MESSAGE })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` })).statusCode).toBe(404);
    caller = asA;
    const own = (await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json() as { messages: unknown[] };
    expect(own.messages).toHaveLength(1);
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).statusCode).toBe(401);
  });
});

describe('SessionStore persistence', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tenancy-sessions-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reloads a session only for the organization that owns it', async () => {
    const writer = new SessionStore({ storageDir: dir, persist: true });
    await writer.init();
    const session = await writer.create('org-a');

    const reader = new SessionStore({ storageDir: dir, persist: true });
    await reader.init();
    expect(reader.get(session.sessionId, 'org-a')?.sessionId).toBe(session.sessionId);
    expect(reader.get(session.sessionId, 'org-b')).toBeNull();
    expect(reader.list('org-b')).toEqual([]);
  });

  it('keeps a stored session that names no organization invisible to everyone', async () => {
    const legacyId = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(dir, `${legacyId}.json`), JSON.stringify({
      sessionId: legacyId, messages: [], appState: {}, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }));
    const store = new SessionStore({ storageDir: dir, persist: true });
    await store.init();
    expect(store.get(legacyId, 'org-a')).toBeNull();
  });
});
