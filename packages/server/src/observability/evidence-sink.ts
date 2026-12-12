import { isDatabaseBusy } from '../db/busy.js';
import type { AppendEvidenceInput, EvidenceEventType, EvidenceRepo } from '../repos/evidence.js';

const NON_DROPPABLE: ReadonlySet<EvidenceEventType> = new Set([
  'execution.failed',
  'execution.cancelled',
  'guardrail.decided',
  'permission.decided',
  'error.observed',
]);

/** Events the sink holds in memory unless configured otherwise. */
const DEFAULT_CAPACITY = 1_024;

/** How long a server stopping waits for queued evidence to be written before it gives up on the rest. */
export const EVIDENCE_SHUTDOWN_FLUSH_TIMEOUT_MS = 10_000;

/** How the sink paces writes that found the database locked by another connection. */
export interface EvidenceBusyBackoff {
  /** Wait before the first retry; each later wait doubles it. */
  initialDelayMs: number;
  /** Longest wait between retries, however long the lock lasts. */
  maxDelayMs: number;
}

/**
 * Waits between retries of a locked write. Each retry blocks the event loop
 * for up to the busy timeout, so the cap keeps a long lock from costing more
 * than a small share of the process's time.
 */
const DEFAULT_BUSY_BACKOFF: EvidenceBusyBackoff = { initialDelayMs: 50, maxDelayMs: 2_000 };

/** Port that records an evidence event and can flush pending ones. */
export interface EvidenceRecorder {
  record(input: AppendEvidenceInput): void;
  flush(): Promise<void>;
}

/**
 * Counts of evidence events queued, accepted, dropped and failed to write, and
 * of writes retried because the database was locked. A non-zero `dropped` or
 * `writeFailures` means evidence was lost; `busyRetries` alone loses nothing.
 */
export interface EvidenceSinkMetrics {
  queued: number;
  accepted: number;
  dropped: number;
  writeFailures: number;
  busyRetries: number;
}

/**
 * Bounded, asynchronous evidence buffer that never blocks execution workers.
 *
 * Events are written one at a time in the order they were recorded, each
 * stamped with the time it was recorded so a delayed write keeps its place in
 * time. A write refused because another connection holds the database lock
 * ({@link isDatabaseBusy}) stays at the head of the queue and is retried with
 * doubling, capped backoff for as long as the lock lasts; nothing behind it is
 * written first. Any other write failure is counted in `writeFailures` and the
 * sink moves on, since retrying it could never succeed.
 *
 * The queue never holds more than `capacity` events. When it is full, the
 * oldest low-priority event is dropped to make room; when every queued event is
 * critical, a new low-priority event is dropped. A new critical event is
 * written at once, synchronously, while the database is answering; while a
 * busy retry is pending, or once such a synchronous write has found the lock,
 * that write would only block on the same lock, so the new event is dropped
 * instead until a queued write succeeds. Every drop is counted in `dropped`.
 */
export class AsyncEvidenceSink implements EvidenceRecorder {
  private readonly queue: AppendEvidenceInput[] = [];
  private draining = false;
  private busyRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** A synchronous write at capacity found the lock; cleared once a queued write gets an answer. */
  private lockedOutAtCapacity = false;
  private consecutiveBusyFailures = 0;
  private readonly waiters: Array<() => void> = [];
  private accepted = 0;
  private dropped = 0;
  private writeFailures = 0;
  private busyRetries = 0;

  /**
   * @param writer appends one event to storage
   * @param capacity most events held in memory at once
   * @param busyBackoff how writes refused on a locked database are paced
   * @throws Error when `capacity` is not a positive integer or the backoff is not positive and ordered
   */
  constructor(
    private readonly writer: Pick<EvidenceRepo, 'append'>,
    private readonly capacity = DEFAULT_CAPACITY,
    private readonly busyBackoff: EvidenceBusyBackoff = DEFAULT_BUSY_BACKOFF,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('capacity must be positive');
    if (!(busyBackoff.initialDelayMs > 0) || !(busyBackoff.maxDelayMs >= busyBackoff.initialDelayMs)) {
      throw new Error('busy backoff delays must be positive, and the longest at least the first');
    }
  }

  /** Queues `input` for writing, stamped with the current time unless it carries its own. */
  record(input: AppendEvidenceInput): void {
    const stamped: AppendEvidenceInput = input.occurredAt === undefined ? { ...input, occurredAt: new Date().toISOString() } : input;
    if (this.queue.length >= this.capacity) {
      const removable = this.queue.findIndex((item) => !NON_DROPPABLE.has(item.eventType));
      if (removable >= 0) {
        this.queue.splice(removable, 1);
        this.dropped += 1;
      } else if (NON_DROPPABLE.has(stamped.eventType) && !this.waitingOnLock()) {
        // Critical evidence must not be discarded during an error storm. The
        // synchronous fallback applies backpressure only to this rare path;
        // ordinary telemetry remains bounded and asynchronous.
        this.writeNow(stamped);
        return;
      } else {
        // Every slot holds critical evidence, and either this event is
        // low-priority or the database is locked: the buffer stays bounded.
        this.dropped += 1;
        return;
      }
    }
    this.queue.push(stamped);
    this.accepted += 1;
    this.scheduleDrain();
  }

  /** The sink's counters as of now. */
  metrics(): EvidenceSinkMetrics {
    return {
      queued: this.queue.length,
      accepted: this.accepted,
      dropped: this.dropped,
      writeFailures: this.writeFailures,
      busyRetries: this.busyRetries,
    };
  }

  /**
   * Resolves once every queued event has been written or counted as failed.
   * With `timeoutMs`, resolves after that long even if events are still
   * queued, for example behind a lock that outlasts a shutdown; `metrics().queued`
   * then says how many were not written.
   */
  flush(timeoutMs?: number): Promise<void> {
    if (!this.draining && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      if (timeoutMs === undefined) {
        this.waiters.push(resolve);
        return;
      }
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(done);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(done);
    });
  }

  private waitingOnLock(): boolean {
    return this.busyRetryTimer !== undefined || this.lockedOutAtCapacity;
  }

  private writeNow(input: AppendEvidenceInput): void {
    try {
      this.writer.append(input);
      this.accepted += 1;
    } catch (error) {
      if (isDatabaseBusy(error)) {
        // Each further attempt would block the event loop for a whole busy
        // timeout, so later critical events at capacity are dropped instead
        // until a queued write shows the database answering again.
        this.lockedOutAtCapacity = true;
        this.dropped += 1;
        return;
      }
      this.writeFailures += 1;
    }
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => this.drainOne());
  }

  private drainOne(): void {
    const item = this.queue[0];
    if (item) {
      try {
        this.writer.append(item);
        this.consecutiveBusyFailures = 0;
        this.lockedOutAtCapacity = false;
      } catch (error) {
        if (isDatabaseBusy(error)) {
          this.retryAfterLock();
          return;
        }
        // Evidence is best-effort; the execution path remains authoritative.
        this.consecutiveBusyFailures = 0;
        this.lockedOutAtCapacity = false;
        this.writeFailures += 1;
      }
      this.queue.shift();
    }
    if (this.queue.length > 0) {
      queueMicrotask(() => this.drainOne());
      return;
    }
    this.draining = false;
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /** Leaves the refused event at the head of the queue and tries it again after the backoff. */
  private retryAfterLock(): void {
    const { initialDelayMs, maxDelayMs } = this.busyBackoff;
    const delayMs = Math.min(maxDelayMs, initialDelayMs * 2 ** this.consecutiveBusyFailures);
    this.consecutiveBusyFailures += 1;
    this.busyRetries += 1;
    this.busyRetryTimer = setTimeout(() => {
      this.busyRetryTimer = undefined;
      this.drainOne();
    }, delayMs);
    // A lock held at exit must not keep the process alive; shutdown waits through flush instead.
    this.busyRetryTimer.unref();
  }
}
