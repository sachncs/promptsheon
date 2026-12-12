import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { AsyncEvidenceSink } from '../src/observability/evidence-sink.js';
import type { AppendEvidenceInput, EvidenceRepo } from '../src/repos/evidence.js';
import { recordingEvidenceWriter } from './helpers/evidence.js';

function input(eventType: AppendEvidenceInput['eventType'], correlationId: string): AppendEvidenceInput {
  return { eventType, organizationId: 'org-1', correlationId, payload: { correlationId } };
}

describe('AsyncEvidenceSink', () => {
  it('writes asynchronously and flushes pending evidence', async () => {
    const written: AppendEvidenceInput[] = [];
    const sink = new AsyncEvidenceSink(recordingEvidenceWriter(written));
    sink.record(input('execution.completed', 'one'));
    expect(written).toHaveLength(0);
    await sink.flush();
    expect(written.map((record) => record.correlationId)).toEqual(['one']);
  });

  it('bounds low-priority telemetry while preserving failure evidence', async () => {
    const written: AppendEvidenceInput[] = [];
    const sink = new AsyncEvidenceSink(recordingEvidenceWriter(written), 2);
    sink.record(input('model.called', 'model-1'));
    sink.record(input('model.called', 'model-2'));
    sink.record(input('model.called', 'model-3'));
    sink.record(input('execution.failed', 'failed'));
    expect(sink.metrics().dropped).toBe(2);
    await sink.flush();
    expect(written.map((record) => record.correlationId)).toEqual(['model-3', 'failed']);
  });

  it('swallows telemetry writer failures', async () => {
    const sink = new AsyncEvidenceSink({ append: () => { throw new Error('telemetry unavailable'); } });
    sink.record(input('error.observed', 'error'));
    await expect(sink.flush()).resolves.toBeUndefined();
    expect(sink.metrics().writeFailures).toBe(1);
  });

  it('never exceeds capacity during a high-priority event storm', async () => {
    const written: AppendEvidenceInput[] = [];
    const sink = new AsyncEvidenceSink(recordingEvidenceWriter(written), 2);
    sink.record(input('execution.failed', 'failed-1'));
    sink.record(input('error.observed', 'error-1'));
    sink.record(input('execution.cancelled', 'cancelled-1'));
    expect(sink.metrics().queued).toBe(2);
    expect(sink.metrics().dropped).toBe(0);
    expect(written.map((record) => record.correlationId)).toEqual(['cancelled-1']);
    await sink.flush();
    expect(written.map((record) => record.correlationId)).toEqual(['cancelled-1', 'failed-1', 'error-1']);
  });
});

/** The error better-sqlite3 throws when another connection holds the lock past the busy timeout. */
function lockedError(): Error {
  return new Database.SqliteError('database is locked', 'SQLITE_BUSY');
}

/** A writer that refuses every write while `locked` is set, as SQLite does while another process holds the lock. */
function lockableWriter(written: AppendEvidenceInput[]): { writer: Pick<EvidenceRepo, 'append'>; lock: () => void; unlock: () => void; attempts: () => number } {
  let locked = false;
  let attempts = 0;
  const recording = recordingEvidenceWriter(written);
  return {
    writer: { append: (item) => { attempts += 1; if (locked) throw lockedError(); return recording.append(item); } },
    lock: () => { locked = true; },
    unlock: () => { locked = false; },
    attempts: () => attempts,
  };
}

const BACKOFF = { initialDelayMs: 10, maxDelayMs: 40 };

describe('AsyncEvidenceSink on a locked database', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps evidence refused by a lock and writes all of it, in order, once the lock is released', async () => {
    vi.useFakeTimers();
    const written: AppendEvidenceInput[] = [];
    const database = lockableWriter(written);
    const sink = new AsyncEvidenceSink(database.writer, 8, BACKOFF);
    database.lock();
    for (const id of ['one', 'two', 'three']) sink.record(input('execution.failed', id));
    await vi.advanceTimersByTimeAsync(500);
    expect(written).toHaveLength(0);
    expect(sink.metrics()).toMatchObject({ queued: 3, writeFailures: 0, dropped: 0 });

    database.unlock();
    await vi.advanceTimersByTimeAsync(BACKOFF.maxDelayMs);
    await sink.flush();
    expect(written.map((record) => record.correlationId)).toEqual(['one', 'two', 'three']);
    expect(sink.metrics()).toMatchObject({ queued: 0, accepted: 3, writeFailures: 0, dropped: 0 });
  });

  it('backs off doubling to a cap, so a long lock costs few attempts', async () => {
    vi.useFakeTimers();
    const database = lockableWriter([]);
    const sink = new AsyncEvidenceSink(database.writer, 8, BACKOFF);
    database.lock();
    sink.record(input('execution.failed', 'held'));
    await vi.advanceTimersByTimeAsync(0);
    expect(database.attempts()).toBe(1);
    // Waits of 10, 20, then 40 ms each: attempts at 10, 30, 70, 110, 150 ... 390.
    await vi.advanceTimersByTimeAsync(400);
    expect(database.attempts()).toBe(1 + 3 + Math.floor((400 - 70) / BACKOFF.maxDelayMs));
    expect(sink.metrics().busyRetries).toBe(database.attempts());
    database.unlock();
    await vi.advanceTimersByTimeAsync(BACKOFF.maxDelayMs);
    expect(sink.metrics().queued).toBe(0);
  });

  it('still counts and skips a write that fails for any other reason', async () => {
    const written: AppendEvidenceInput[] = [];
    let calls = 0;
    const sink = new AsyncEvidenceSink({
      append: (item) => {
        calls += 1;
        if (item.correlationId === 'bad') throw new Database.SqliteError('constraint failed', 'SQLITE_CONSTRAINT');
        return recordingEvidenceWriter(written).append(item);
      },
    }, 8, BACKOFF);
    sink.record(input('execution.failed', 'bad'));
    sink.record(input('execution.failed', 'good'));
    await sink.flush();
    expect(calls).toBe(2);
    expect(written.map((record) => record.correlationId)).toEqual(['good']);
    expect(sink.metrics()).toMatchObject({ writeFailures: 1, busyRetries: 0 });
  });

  it('stays bounded while locked: drops low-priority first, then refuses new critical evidence without blocking on the lock', async () => {
    vi.useFakeTimers();
    const written: AppendEvidenceInput[] = [];
    const database = lockableWriter(written);
    const sink = new AsyncEvidenceSink(database.writer, 2, BACKOFF);
    database.lock();
    sink.record(input('execution.failed', 'failed-1'));
    sink.record(input('model.called', 'model-1'));
    await vi.advanceTimersByTimeAsync(0);
    sink.record(input('execution.cancelled', 'cancelled-1'));
    expect(sink.metrics()).toMatchObject({ queued: 2, dropped: 1 });
    const attemptsBefore = database.attempts();
    sink.record(input('error.observed', 'error-1'));
    expect(database.attempts()).toBe(attemptsBefore);
    expect(sink.metrics()).toMatchObject({ queued: 2, dropped: 2, writeFailures: 0 });

    database.unlock();
    await vi.advanceTimersByTimeAsync(BACKOFF.maxDelayMs);
    expect(written.map((record) => record.correlationId)).toEqual(['failed-1', 'cancelled-1']);
  });

  it('blocks on the lock at most once when a burst of critical events overflows before the drain has run', async () => {
    vi.useFakeTimers();
    const written: AppendEvidenceInput[] = [];
    const database = lockableWriter(written);
    const sink = new AsyncEvidenceSink(database.writer, 2, BACKOFF);
    database.lock();
    // One synchronous burst: the queue fills before its drain gets a turn, so no lock retry is pending yet.
    for (const id of ['queued-1', 'queued-2', 'over-1', 'over-2', 'over-3']) sink.record(input('error.observed', id));
    expect(database.attempts()).toBe(1);
    expect(sink.metrics()).toMatchObject({ queued: 2, dropped: 3, writeFailures: 0 });

    database.unlock();
    await vi.advanceTimersByTimeAsync(BACKOFF.maxDelayMs);
    await sink.flush();
    sink.record(input('error.observed', 'queued-3'));
    sink.record(input('error.observed', 'queued-4'));
    sink.record(input('error.observed', 'after-unlock'));
    await sink.flush();
    // Once the database answers again, a critical event at capacity is written at once.
    expect(written.map((record) => record.correlationId)).toEqual(['queued-1', 'queued-2', 'after-unlock', 'queued-3', 'queued-4']);
  });

  it('stamps each event with when it was recorded, not when a delayed write lands', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-13T00:00:00.000Z') });
    const written: AppendEvidenceInput[] = [];
    const database = lockableWriter(written);
    const sink = new AsyncEvidenceSink(database.writer, 8, BACKOFF);
    database.lock();
    sink.record(input('execution.failed', 'early'));
    await vi.advanceTimersByTimeAsync(300);
    database.unlock();
    await vi.advanceTimersByTimeAsync(BACKOFF.maxDelayMs);
    expect(written[0]?.occurredAt).toBe('2026-12-13T00:00:00.000Z');
  });

  it('gives up waiting at the flush deadline and reports what is still queued', async () => {
    vi.useFakeTimers();
    const database = lockableWriter([]);
    const sink = new AsyncEvidenceSink(database.writer, 8, BACKOFF);
    database.lock();
    sink.record(input('execution.failed', 'stuck'));
    const flushed = sink.flush(1_000);
    let settled = false;
    void flushed.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(sink.metrics().queued).toBe(1);
  });
});
