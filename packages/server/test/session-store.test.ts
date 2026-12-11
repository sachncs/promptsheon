import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { SESSION_LIMITS } from '@promptsheon/shared';
import { ConversationSessionRepo, SessionFullError } from '../src/repos/conversation-session.js';
import { IMPORTED_SESSION_SUFFIX, importLegacySessionFiles } from '../src/sessions/legacy-import.js';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-1';
const OTHER = 'org-2';
const HELLO = { role: 'user' as const, content: [{ text: 'hello' }] };

function seedOrgs(db: Database.Database): void {
  for (const id of [ORG, OTHER]) {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')").run(id, id, id);
  }
}

describe('ConversationSessionRepo', () => {
  let db: Database.Database;
  let sessions: ConversationSessionRepo;
  beforeEach(() => {
    db = buildTestDb();
    seedOrgs(db);
    sessions = new ConversationSessionRepo(db);
  });
  afterEach(() => db.close());

  it('creates an empty session and reads it back', () => {
    const session = sessions.create(ORG);
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(session).toMatchObject({ organizationId: ORG, messages: [], appState: {} });
    expect(sessions.get(session.sessionId, ORG)).toEqual(session);
  });

  it('appends messages in order and survives a new repo on the same database', () => {
    const session = sessions.create(ORG);
    sessions.appendMessages(session.sessionId, ORG, [HELLO, { role: 'assistant', content: [{ text: 'hi' }] }]);
    sessions.appendMessages(session.sessionId, ORG, [{ role: 'user', content: [{ text: 'again' }] }]);
    const reread = new ConversationSessionRepo(db).get(session.sessionId, ORG);
    expect(reread?.messages.map((message) => message.content[0]?.text)).toEqual(['hello', 'hi', 'again']);
  });

  it('treats another organization\'s session as missing', () => {
    const session = sessions.create(ORG);
    expect(sessions.get(session.sessionId, OTHER)).toBeNull();
    expect(sessions.appendMessages(session.sessionId, OTHER, [HELLO])).toBeNull();
    expect(sessions.delete(session.sessionId, OTHER)).toBe(false);
    expect(sessions.list(OTHER)).toEqual([]);
    expect(sessions.get(session.sessionId, ORG)?.messages).toEqual([]);
  });

  it('deletes a session with its messages', () => {
    const session = sessions.create(ORG);
    sessions.appendMessages(session.sessionId, ORG, [HELLO]);
    expect(sessions.delete(session.sessionId, ORG)).toBe(true);
    expect(sessions.get(session.sessionId, ORG)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM conversation_session_messages').get()).toEqual({ n: 0 });
  });

  it('refuses an append past the session limit and keeps none of it', () => {
    const session = sessions.create(ORG);
    db.prepare('UPDATE conversation_sessions SET message_count = ? WHERE id = ?').run(SESSION_LIMITS.maxMessagesPerSession - 1, session.sessionId);
    expect(() => sessions.appendMessages(session.sessionId, ORG, [HELLO, HELLO])).toThrow(SessionFullError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM conversation_session_messages').get()).toEqual({ n: 0 });
    expect(sessions.appendMessages(session.sessionId, ORG, [HELLO])?.messages).toHaveLength(1);
  });

  it('removes an organization\'s sessions with the organization', () => {
    const session = sessions.create(ORG);
    db.pragma('foreign_keys = ON');
    db.prepare('DELETE FROM orgs WHERE id = ?').run(ORG);
    expect(sessions.get(session.sessionId, ORG)).toBeNull();
  });
});

describe('importLegacySessionFiles', () => {
  let db: Database.Database;
  let sessions: ConversationSessionRepo;
  let dir: string;
  const id = '00000000-0000-4000-8000-000000000001';
  const file = (sessionId: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    sessionId, messages: [HELLO], appState: { k: 1 }, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', ...extra,
  });
  beforeEach(() => {
    db = buildTestDb();
    seedOrgs(db);
    sessions = new ConversationSessionRepo(db);
    dir = mkdtempSync(join(tmpdir(), 'legacy-sessions-'));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('moves a file\'s session into its organization once and marks the file imported', async () => {
    writeFileSync(join(dir, `${id}.json`), file(id, { organizationId: ORG }));
    expect(await importLegacySessionFiles(dir, sessions, null)).toEqual({ imported: 1, skipped: [] });
    expect(sessions.get(id, ORG)).toMatchObject({ messages: [HELLO], appState: { k: 1 }, createdAt: '2026-01-01T00:00:00Z' });
    expect(sessions.get(id, OTHER)).toBeNull();
    expect(existsSync(join(dir, `${id}.json${IMPORTED_SESSION_SUFFIX}`))).toBe(true);
    expect(await importLegacySessionFiles(dir, sessions, null)).toEqual({ imported: 0, skipped: [] });
  });

  it('gives a file without an organization to the sole organization, and otherwise leaves it in place', async () => {
    writeFileSync(join(dir, `${id}.json`), file(id));
    const unowned = await importLegacySessionFiles(dir, sessions, null);
    expect(unowned.imported).toBe(0);
    expect(unowned.skipped).toEqual([{ file: `${id}.json`, reason: expect.stringContaining('names no organization') }]);
    expect(existsSync(join(dir, `${id}.json`))).toBe(true);

    expect((await importLegacySessionFiles(dir, sessions, ORG)).imported).toBe(1);
    expect(sessions.get(id, ORG)?.messages).toEqual([HELLO]);
  });

  it('reports a malformed file instead of dropping it silently', async () => {
    writeFileSync(join(dir, 'broken.json'), '{not json');
    const result = await importLegacySessionFiles(dir, sessions, ORG);
    expect(result.skipped).toEqual([{ file: 'broken.json', reason: expect.any(String) }]);
    expect(existsSync(join(dir, 'broken.json'))).toBe(true);
  });

  it('does nothing when the directory does not exist', async () => {
    expect(await importLegacySessionFiles(join(dir, 'missing'), sessions, ORG)).toEqual({ imported: 0, skipped: [] });
  });
});

describe('session routes', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let caller: string | undefined;
  beforeEach(async () => {
    db = buildTestDb();
    seedOrgs(db);
    caller = ORG;
    app = Fastify();
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = testOrgContext(caller, 'editor', `user-${caller}`);
    });
    registerSessionRoutes(app, { sessions: new ConversationSessionRepo(db) });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const create = async (): Promise<string> => {
    const response = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    expect(response.statusCode).toBe(201);
    return (response.json() as { sessionId: string }).sessionId;
  };

  it('creates, reads, appends to and deletes a session', async () => {
    const id = await create();
    const appended = await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { messages: [HELLO] } });
    expect(appended.json()).toMatchObject({ sessionId: id, organizationId: ORG, messages: [HELLO] });
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).json()).toMatchObject({ messages: [HELLO] });
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).statusCode).toBe(404);
  });

  it('answers 404 to another organization and 401 without one', async () => {
    const id = await create();
    caller = OTHER;
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { messages: [HELLO] } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${id}` })).statusCode).toBe(404);
    caller = undefined;
    expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: {} })).statusCode).toBe(401);
  });

  it('rejects malformed identifiers, unknown fields and oversized or non-text messages', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/sessions/nope' })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: { capabilityVersionId: 'legacy' } })).statusCode).toBe(422);
    const id = await create();
    const post = (messages: unknown) => app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { messages } });
    expect((await post([{ role: 'user', content: [{ type: 'image' }] }])).statusCode).toBe(422);
    expect((await post([])).statusCode).toBe(422);
    expect((await post([{ role: 'user', content: [{ text: 'x'.repeat(SESSION_LIMITS.maxTextChars + 1) }] }])).statusCode).toBe(422);
    expect((await post(Array.from({ length: SESSION_LIMITS.maxMessagesPerAppend + 1 }, () => HELLO))).statusCode).toBe(422);
  });

  it('answers 409 SESSION_FULL when the session is at its limit', async () => {
    const id = await create();
    db.prepare('UPDATE conversation_sessions SET message_count = ? WHERE id = ?').run(SESSION_LIMITS.maxMessagesPerSession, id);
    const response = await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { messages: [HELLO] } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'SESSION_FULL' } });
  });
});
