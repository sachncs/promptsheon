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

/**
 * In-process admission control for evolution runs: one run per key and a
 * global concurrency cap. State lives in this process only, so it protects a
 * single server instance, not a cluster.
 */
export class RunLock {
  private readonly active = new Set<string>();

  constructor(private readonly maxConcurrent: number) {}

  /** Claims `key`; the returned function releases it and is safe to call twice. */
  acquire(key: string): () => void {
    if (this.active.has(key)) throw new EvolutionInProgressError(key);
    if (this.active.size >= this.maxConcurrent) throw new EvolutionCapacityError(this.maxConcurrent);
    this.active.add(key);
    return () => { this.active.delete(key); };
  }
}
