/** Raised when an evolution is already running for the same manifest. */
export class EvolutionInProgressError extends Error {
  constructor(readonly key: string) {
    super(`an evolution is already running for ${key}`);
    this.name = 'EvolutionInProgressError';
  }
}

/** Raised when the maximum number of concurrent evolutions is reached. */
export class EvolutionCapacityError extends Error {
  constructor(readonly limit: number) {
    super(`at most ${limit} evolutions may run concurrently`);
    this.name = 'EvolutionCapacityError';
  }
}

/** Cross-process lease store a {@link RunLock} uses so one run per key holds across servers. */
export interface SharedRunLeases {
  tryAcquire(key: string, owner: string, ttlMs: number): boolean;
  renew(key: string, owner: string, ttlMs: number): boolean;
  release(key: string, owner: string): void;
}

/** How long a shared lease lives without renewal; renewed every third of it while the run lives. */
export const RUN_LEASE_TTL_MS = 60_000;

/**
 * Admission control for evolution runs: one run per key and a concurrency
 * cap for this process. With `shared` leases, one run per key also holds
 * across every process using the same database; the lease is renewed while
 * the run lives and expires if its process dies.
 */
export class RunLock {
  private readonly active = new Set<string>();

  constructor(
    private readonly maxConcurrent: number,
    private readonly shared?: { leases: SharedRunLeases; owner: string },
  ) {}

  /** Claims `key`; the returned function releases it and is safe to call twice. */
  acquire(key: string): () => void {
    if (this.active.has(key)) throw new EvolutionInProgressError(key);
    if (this.active.size >= this.maxConcurrent) throw new EvolutionCapacityError(this.maxConcurrent);
    const shared = this.shared;
    if (shared && !shared.leases.tryAcquire(key, shared.owner, RUN_LEASE_TTL_MS)) throw new EvolutionInProgressError(key);
    this.active.add(key);
    const renewal = shared
      ? setInterval(() => {
        try {
          shared.leases.renew(key, shared.owner, RUN_LEASE_TTL_MS);
        } catch {
          // A failed renewal lets the lease expire; the run itself is unaffected.
        }
      }, Math.floor(RUN_LEASE_TTL_MS / 3))
      : undefined;
    renewal?.unref();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(renewal);
      this.active.delete(key);
      shared?.leases.release(key, shared.owner);
    };
  }
}
