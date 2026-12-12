import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@promptsheon/shared';
import { createConnection } from '../src/db/connection.js';
import { isDatabaseBusy, retryWhileBusy, rowChangeCounter } from '../src/db/busy.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { SpendGate, admitModelCall, type CostLedger } from '../src/hardening/cost-caps.js';
import { SpendAdmissionScopes } from '../src/hardening/spend-admissions.js';

/** The busy timeout under test: short, so a locked database costs a request this long and no longer. */
const BUSY_TIMEOUT_MS = 100;

/** What the server waited on a locked database before: every request on the process stalled this long. */
const PREVIOUS_BUSY_TIMEOUT_MS = 5_000;

/** A priced model, so the gate admits it without the unpriced-model escape hatch. */
const PRICED_MODEL = 'claude-haiku-5-5';

/** A ledger that books nothing to the database, so admitting a call changes no row. */
const memoryLedger: CostLedger = { record: () => undefined, todayUsed: () => 0 };

function configFor(dbPath: string): AppConfig {
  return {
    server: {
      port: 8080, host: '127.0.0.1', dbPath, casPath: '.test-cas', frontendPath: './frontend/dist', corsOrigin: '',
      logLevel: 'info', nodeEnv: 'test', fipsMode: false, dbBusyTimeoutMs: BUSY_TIMEOUT_MS,
    },
    llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5', apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 0, timeoutMs: 1_000 },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
  };
}

describe('a locked database', () => {
  let directory: string;
  let db: Database.Database;
  let other: Database.Database;
  let app: FastifyInstance;
  let gate: SpendGate;

  /** Pays for one model call: the gate admits it and it settles at a cost. */
  const payForModelCall = (): void => {
    admitModelCall(gate, { orgId: 'org-busy', capabilityId: 'busy-test' }, { modelId: PRICED_MODEL, promptChars: 100, maxOutputTokens: 100 }).settle(0.001);
  };

  /** Another process (a second server, a backup) takes the write lock and keeps it. */
  const holdWriteLock = (): void => {
    other.exec('BEGIN IMMEDIATE');
    other.prepare("INSERT INTO notes (body) VALUES ('held by the other connection')").run();
  };

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'promptsheon-busy-'));
    const dbPath = join(directory, 'busy.db');
    db = createConnection(configFor(dbPath));
    db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    other = new Database(dbPath);
    app = Fastify({ logger: false });
    const spendAdmissions = new SpendAdmissionScopes();
    gate = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 10, capabilityDailyUsd: 10, ledger: memoryLedger }, { onAdmitted: spendAdmissions.noteAdmission });
    registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions });
    app.get('/notes', async () => ({ count: (db.prepare('SELECT count(*) AS count FROM notes').get() as { count: number }).count }));
    app.post('/notes', async (_request, reply) => {
      db.prepare("INSERT INTO notes (body) VALUES ('from a request')").run();
      return reply.code(201).send({ ok: true });
    });
    // Writes several rows in one transaction: all or none of them are kept.
    app.post('/notes/batch', async (_request, reply) => {
      const insert = db.prepare('INSERT INTO notes (body) VALUES (?)');
      db.transaction(() => {
        for (const body of ['batch-1', 'batch-2', 'batch-3']) insert.run(body);
      })();
      return reply.code(201).send({ ok: true });
    });
    // Commits one write, then makes a second in its own transaction after another process has taken the lock.
    app.post('/notes/two-step', async (_request, reply) => {
      db.prepare("INSERT INTO notes (body) VALUES ('first step')").run();
      await Promise.resolve();
      holdWriteLock();
      db.prepare("INSERT INTO notes (body) VALUES ('second step')").run();
      return reply.code(201).send({ ok: true });
    });
    // Pays for a model call, then writes its answer in one transaction.
    app.post('/notes/answer', async (_request, reply) => {
      payForModelCall();
      db.prepare("INSERT INTO notes (body) VALUES ('a paid answer')").run();
      return reply.code(201).send({ ok: true });
    });
    // Starts a model call it does not await, then writes.
    app.post('/notes/answer-later', async (_request, reply) => {
      void Promise.resolve().then(payForModelCall);
      await new Promise((resolve) => setTimeout(resolve, 5));
      db.prepare("INSERT INTO notes (body) VALUES ('an answer started earlier')").run();
      return reply.code(201).send({ ok: true });
    });
    // Waits a while before it writes, while other work runs.
    app.post('/notes/slow', async (_request, reply) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      db.prepare("INSERT INTO notes (body) VALUES ('slow')").run();
      return reply.code(201).send({ ok: true });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (other.inTransaction) other.exec('ROLLBACK');
    other.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('waits only the configured busy timeout', () => {
    expect(db.pragma('busy_timeout', { simple: true })).toBe(BUSY_TIMEOUT_MS);
  });

  it('still answers reads at once while another connection holds the write lock', async () => {
    holdWriteLock();
    const startedAt = Date.now();
    const response = await app.inject({ method: 'GET', url: '/notes' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ count: 0 });
    expect(Date.now() - startedAt).toBeLessThan(BUSY_TIMEOUT_MS);
  });

  it('refuses a write fast with 503 and Retry-After, and takes it when it is sent again', async () => {
    holdWriteLock();
    const startedAt = Date.now();
    const refused = await app.inject({ method: 'POST', url: '/notes' });
    const stalledMs = Date.now() - startedAt;
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.json()).toEqual({ error: { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly', nothingKept: true } });
    expect(stalledMs).toBeGreaterThanOrEqual(BUSY_TIMEOUT_MS - 10);
    expect(stalledMs).toBeLessThan(PREVIOUS_BUSY_TIMEOUT_MS / 5);

    // The lock holder finishes; the caller retries as told, and nothing is lost.
    other.exec('COMMIT');
    const retried = await app.inject({ method: 'POST', url: '/notes' });
    expect(retried.statusCode).toBe(201);
    expect(db.prepare('SELECT body FROM notes ORDER BY id').all()).toEqual([
      { body: 'held by the other connection' },
      { body: 'from a request' },
    ]);
  });

  it('stalls the rest of the process no longer than the busy timeout', async () => {
    holdWriteLock();
    const startedAt = Date.now();
    const timerFired = new Promise<number>((resolve) => setTimeout(() => resolve(Date.now() - startedAt), 1));
    // better-sqlite3 waits synchronously: nothing else on the event loop runs during the wait.
    expect(() => db.prepare("INSERT INTO notes (body) VALUES ('blocked')").run()).toThrow(/locked/);
    expect(await timerFired).toBeLessThan(PREVIOUS_BUSY_TIMEOUT_MS / 5);
  });

  it('recognises only lock failures as busy', () => {
    holdWriteLock();
    let lockFailure: unknown;
    try {
      db.prepare("INSERT INTO notes (body) VALUES ('blocked')").run();
    } catch (error) {
      lockFailure = error;
    }
    expect(isDatabaseBusy(lockFailure)).toBe(true);
    expect(isDatabaseBusy(new Database.SqliteError('constraint failed', 'SQLITE_CONSTRAINT'))).toBe(false);
    expect(isDatabaseBusy(new Error('SQLITE_BUSY: database is locked'))).toBe(false);
  });

  it('retries a background write until the lock is released, without blocking the event loop between attempts', async () => {
    holdWriteLock();
    setTimeout(() => other.exec('COMMIT'), BUSY_TIMEOUT_MS * 2);
    let attempts = 0;
    await retryWhileBusy(() => {
      attempts += 1;
      return db.prepare("INSERT INTO notes (body) VALUES ('background')").run();
    }, { attempts: 10, delayMs: 20 });
    expect(attempts).toBeGreaterThan(1);
    expect(db.prepare("SELECT count(*) AS count FROM notes WHERE body = 'background'").get()).toEqual({ count: 1 });
  });

  it('gives a write up after its last attempt, and never retries any other failure', async () => {
    holdWriteLock();
    let attempts = 0;
    await expect(retryWhileBusy(() => {
      attempts += 1;
      return db.prepare("INSERT INTO notes (body) VALUES ('blocked')").run();
    }, { attempts: 2, delayMs: 1 })).rejects.toSatisfy(isDatabaseBusy);
    expect(attempts).toBe(2);

    let failures = 0;
    await expect(retryWhileBusy(() => {
      failures += 1;
      throw new Database.SqliteError('constraint failed', 'SQLITE_CONSTRAINT');
    }, { attempts: 5, delayMs: 1 })).rejects.toThrow('constraint failed');
    expect(failures).toBe(1);
  });

  it('says nothing was kept when a handler that writes in one transaction is refused, and that is true', async () => {
    holdWriteLock();
    const refused = await app.inject({ method: 'POST', url: '/notes/batch' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: true } });
    other.exec('ROLLBACK');
    expect(db.prepare('SELECT count(*) AS count FROM notes').get()).toEqual({ count: 0 });
  });

  it('does not say nothing was kept when the handler committed a write before it was refused', async () => {
    const refused = await app.inject({ method: 'POST', url: '/notes/two-step' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: false } });
    other.exec('ROLLBACK');
    // The first step was kept: sending the request again would write it twice.
    expect(db.prepare('SELECT body FROM notes ORDER BY id').all()).toEqual([{ body: 'first step' }]);
  });

  it('does not say nothing was kept when the request paid for a model call before its write was refused', async () => {
    holdWriteLock();
    const refused = await app.inject({ method: 'POST', url: '/notes/answer', payload: { question: 'a body the server parses first' } });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: false } });
    other.exec('ROLLBACK');
    // No row was written: only the model call tells this refusal from a harmless one.
    expect(db.prepare('SELECT count(*) AS count FROM notes').get()).toEqual({ count: 0 });
  });

  it('counts a model call the request started without awaiting it', async () => {
    holdWriteLock();
    const refused = await app.inject({ method: 'POST', url: '/notes/answer-later' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: false } });
  });

  it('does not count a model call made outside the request against it', async () => {
    holdWriteLock();
    let backgroundPaid = false;
    // A background job pays for a call while the request waits; the timer is set outside any request.
    setTimeout(() => { payForModelCall(); backgroundPaid = true; }, 5);
    const refused = await app.inject({ method: 'POST', url: '/notes/slow' });
    expect(backgroundPaid).toBe(true);
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: true } });
  });

  it('never says nothing was kept when it cannot count the request\'s model calls', async () => {
    const unmetered = Fastify({ logger: false });
    registerErrorHandler(unmetered, { rowChanges: rowChangeCounter(db) });
    unmetered.post('/notes', async () => db.prepare("INSERT INTO notes (body) VALUES ('blocked')").run());
    await unmetered.ready();
    holdWriteLock();
    const refused = await unmetered.inject({ method: 'POST', url: '/notes' });
    await unmetered.close();
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: false } });
  });

  it('never says nothing was kept when it cannot count the connection\'s writes', async () => {
    const bare = Fastify({ logger: false });
    registerErrorHandler(bare);
    bare.post('/notes', async () => db.prepare("INSERT INTO notes (body) VALUES ('blocked')").run());
    await bare.ready();
    holdWriteLock();
    const refused = await bare.inject({ method: 'POST', url: '/notes' });
    await bare.close();
    expect(refused.json()).toMatchObject({ error: { code: 'DATABASE_BUSY', nothingKept: false } });
  });
});
