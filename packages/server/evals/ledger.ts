import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { computeCostUsd, type TokenUsage } from '../src/llm/pricing.js';

/** Hard cap on live spend for the whole evaluation effort, in USD. */
export const SPEND_CAP_USD = 3;

/** How long a booking waits for another process to release the ledger lock. */
const LOCK_TIMEOUT_MS = 10_000;
/** A lock older than this was left by a crashed process and is taken over. */
const STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MS = 10;

/** Characters per token used for the pre-flight prompt estimate; deliberately pessimistic for English. */
const CHARS_PER_TOKEN = 3;

/** One billed model call. */
export interface LedgerEntry {
  at: string;
  label: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  costUsd: number;
}

/** Raised before a call that could push cumulative spend over the cap. */
export class SpendCapError extends Error {
  constructor(readonly spentUsd: number, readonly estimateUsd: number, readonly capUsd: number) {
    super(`spend cap reached: $${spentUsd.toFixed(4)} spent + $${estimateUsd.toFixed(4)} worst-case for the next call exceeds $${capUsd.toFixed(2)}`);
    this.name = 'SpendCapError';
  }
}

/**
 * Persistent record of every live model call and its cost.
 *
 * A call is admitted only when everything already spent, every in-flight
 * reservation, and this call's worst case (estimated prompt plus the full
 * output budget) fit under the cap. State is saved after each booking, so a
 * crashed run still counts toward the cap on the next start.
 *
 * Several processes may share one ledger file (parallel recording runs):
 * admission re-reads what the others have booked, and each booking re-reads
 * and rewrites the file under an exclusive lock, so no booking is lost.
 */
export class SpendLedger {
  private readonly entries: LedgerEntry[];
  private reservedUsd = 0;
  private nextReservation = 0;
  private readonly reservations = new Map<number, number>();

  constructor(private readonly path: string, private readonly capUsd: number = SPEND_CAP_USD) {
    this.entries = existsSync(path) ? parseLedger(readFileSync(path, 'utf8'), path) : [];
  }

  /** Total USD booked so far, excluding in-flight reservations. */
  get spentUsd(): number {
    return this.entries.reduce((sum, entry) => sum + entry.costUsd, 0);
  }

  /** Number of booked calls. */
  get calls(): number {
    return this.entries.length;
  }

  /** Booked calls since `fromIndex`, for per-run accounting. */
  entriesSince(fromIndex: number): readonly LedgerEntry[] {
    return this.entries.slice(fromIndex);
  }

  /**
   * Admits one call or throws {@link SpendCapError}.
   *
   * @returns a reservation id to pass to {@link settle} or {@link release}.
   */
  reserve(modelId: string, promptChars: number, maxOutputTokens: number): number {
    this.reload();
    const estimate = computeCostUsd(modelId, { inputTokens: Math.ceil(promptChars / CHARS_PER_TOKEN), outputTokens: maxOutputTokens });
    if (estimate === undefined) throw new Error(`model ${modelId} has no verified price; refusing to spend`);
    if (this.spentUsd + this.reservedUsd + estimate > this.capUsd) throw new SpendCapError(this.spentUsd + this.reservedUsd, estimate, this.capUsd);
    this.nextReservation += 1;
    this.reservations.set(this.nextReservation, estimate);
    this.reservedUsd += estimate;
    return this.nextReservation;
  }

  /** Books the real usage of a finished call and frees its reservation. */
  settle(reservation: number, label: string, modelId: string, usage: TokenUsage): LedgerEntry {
    this.release(reservation);
    const costUsd = computeCostUsd(modelId, usage);
    if (costUsd === undefined) throw new Error(`model ${modelId} has no verified price`);
    const entry: LedgerEntry = {
      at: new Date().toISOString(),
      label,
      modelId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
      cacheWriteInputTokens: usage.cacheWriteInputTokens ?? 0,
      costUsd,
    };
    this.withLock(() => {
      this.reload();
      this.entries.push(entry);
      this.save();
    });
    return entry;
  }

  /** Frees a reservation for a call that produced no billable usage. */
  release(reservation: number): void {
    const held = this.reservations.get(reservation);
    if (held === undefined) return;
    this.reservations.delete(reservation);
    this.reservedUsd -= held;
  }

  /** Replaces the in-memory entries with what is on disk, including other processes' bookings. */
  private reload(): void {
    if (!existsSync(this.path)) return;
    this.entries.splice(0, this.entries.length, ...parseLedger(readFileSync(this.path, 'utf8'), this.path));
  }

  /** Runs `update` while holding the ledger's lock file. */
  private withLock(update: () => void): void {
    const lock = `${this.path}.lock`;
    mkdirSync(dirname(this.path), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, 'wx'));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (isStale(lock)) {
          rmSync(lock, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`spend ledger ${this.path} is locked by another process`, { cause: error });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
      }
    }
    try {
      update();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ capUsd: this.capUsd, spentUsd: this.spentUsd, entries: this.entries }, null, 2)}\n`);
    renameSync(temporary, this.path);
  }
}

function isStale(lock: string): boolean {
  try {
    return Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS;
  } catch {
    return false;
  }
}

function parseLedger(text: string, path: string): LedgerEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`spend ledger ${path} is corrupt; fix or restore it rather than risk overspending`, { cause: error });
  }
  const entries = (parsed as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) throw new Error(`spend ledger ${path} has no entries array`);
  return entries as LedgerEntry[];
}
