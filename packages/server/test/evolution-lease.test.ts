import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { EvolutionLeaseRepo } from '../src/repos/evolution-lease.js';
import { EvolutionInProgressError, RUN_LEASE_TTL_MS, RunLock } from '../src/agents/evolution/run-lock.js';
import { buildTestDb } from './helpers/db.js';

describe('RunLock with shared evolution leases', () => {
  let db: Database.Database;
  let now: number;
  let leases: EvolutionLeaseRepo;

  beforeEach(() => {
    db = buildTestDb();
    now = 1_000_000;
    leases = new EvolutionLeaseRepo(db, () => now);
  });
  afterEach(() => db.close());

  it('admits one run per key across processes and frees the key on release', () => {
    const first = new RunLock(4, { leases, owner: 'process-a' });
    const second = new RunLock(4, { leases, owner: 'process-b' });

    const release = first.acquire('org:hash');
    expect(() => second.acquire('org:hash')).toThrow(EvolutionInProgressError);
    second.acquire('org:other')();

    release();
    release();
    second.acquire('org:hash')();
  });

  it('lets another process take a lease whose holder stopped renewing it', () => {
    const crashed = new RunLock(4, { leases, owner: 'process-a' });
    const survivor = new RunLock(4, { leases, owner: 'process-b' });
    crashed.acquire('org:hash');

    now += RUN_LEASE_TTL_MS - 1;
    expect(() => survivor.acquire('org:hash')).toThrow(EvolutionInProgressError);
    now += 1;
    const release = survivor.acquire('org:hash');

    // The crashed holder's late release must not free the survivor's lease.
    leases.release('org:hash', 'process-a');
    expect(leases.tryAcquire('org:hash', 'process-c', RUN_LEASE_TTL_MS)).toBe(false);
    release();
  });

  it('extends a held lease and refuses to renew one it lost', () => {
    expect(leases.tryAcquire('k', 'a', 100)).toBe(true);
    now += 90;
    expect(leases.renew('k', 'a', 100)).toBe(true);
    now += 90;
    expect(leases.tryAcquire('k', 'b', 100)).toBe(false);
    now += 20;
    expect(leases.tryAcquire('k', 'b', 100)).toBe(true);
    expect(leases.renew('k', 'a', 100)).toBe(false);
  });
});
