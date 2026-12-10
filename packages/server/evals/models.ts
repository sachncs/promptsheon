/**
 * Model decorators and fixtures for the eval harness. All of them wrap a
 * Strands `Model`, so the executor, planner and compiler under test stay the
 * real production code; only the wire below the model is observed or replaced.
 */
import { Model } from '@strands-agents/sdk';
import type { BaseModelConfig, Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import type { TokenUsage } from '../src/llm/pricing.js';
import type { SpendLedger } from './ledger.js';

/** Stream events of one model call. */
export type RecordedTurn = ModelStreamEvent[];

/** Recorded model traffic of one case, keyed by node id (executor) or `model-<n>` (planner, compiler). */
export interface Fixture {
  caseId: string;
  modelId: string;
  recordedAt: string;
  streams: Record<string, RecordedTurn[]>;
}

/** Hook points of {@link ObservedModel}; every member is optional. */
export interface ModelObserver {
  /** Runs before the call reaches the inner model; may throw to refuse it. */
  onStart?(messages: Message[], options: StreamOptions | undefined): void;
  onEvent?(event: ModelStreamEvent): void;
  /** Runs once when the call ends; `ok` is false when it threw or was abandoned. */
  onEnd?(ok: boolean): void;
}

/** Forwards every call to `inner` while notifying `observer`. */
export class ObservedModel extends Model<BaseModelConfig> {
  constructor(private readonly inner: Model<BaseModelConfig>, private readonly observer: ModelObserver) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.inner.updateConfig(modelConfig);
  }

  getConfig(): BaseModelConfig {
    return this.inner.getConfig();
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.observer.onStart?.(messages, options);
    let ok = false;
    try {
      for await (const event of this.inner.stream(messages, options)) {
        this.observer.onEvent?.(event);
        yield event;
      }
      ok = true;
    } finally {
      this.observer.onEnd?.(ok);
    }
  }
}

/** Token usage reported by a stream's metadata event, or `undefined` for other events. */
export function usageOf(event: ModelStreamEvent): TokenUsage | undefined {
  if (event.type !== 'modelMetadataEvent' || !event.usage) return undefined;
  const { inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens } = event.usage;
  return { inputTokens, outputTokens, cacheReadInputTokens: cacheReadInputTokens ?? 0, cacheWriteInputTokens: cacheWriteInputTokens ?? 0 };
}

/** Adds two usages field by field. */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0),
    cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0),
  };
}

/** Zero usage. */
export const NO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };

/** Rough size of a request in characters, used for the pre-flight spend estimate. */
function requestChars(messages: Message[], options: StreamOptions | undefined): number {
  return JSON.stringify(messages).length + JSON.stringify(options?.systemPrompt ?? '').length + JSON.stringify(options?.toolSpecs ?? []).length;
}

/**
 * Gates every call on the spend ledger and books its real usage.
 *
 * @param maxOutputTokens the output budget the wrapped model is pinned to; the worst case the cap must cover.
 */
export function ledgerObserver(ledger: SpendLedger, label: string, modelId: string, maxOutputTokens: number): ModelObserver {
  let reservation: number | undefined;
  let usage: TokenUsage = NO_USAGE;
  return {
    onStart: (messages, options) => {
      usage = NO_USAGE;
      reservation = ledger.reserve(modelId, requestChars(messages, options), maxOutputTokens);
    },
    onEvent: (event) => {
      const reported = usageOf(event);
      if (reported) usage = addUsage(usage, reported);
    },
    onEnd: (ok) => {
      if (reservation === undefined) return;
      // A failed call may still have been billed; book what the stream reported.
      if (ok || usage.inputTokens + usage.outputTokens > 0) ledger.settle(reservation, label, modelId, usage);
      else ledger.release(reservation);
      reservation = undefined;
    },
  };
}

/** Counts calls and sums reported usage into the caller's counters. */
export function countingObserver(totals: { modelCalls: number; usage: TokenUsage }): ModelObserver {
  return {
    onStart: () => {
      totals.modelCalls += 1;
    },
    onEvent: (event) => {
      const reported = usageOf(event);
      if (reported) totals.usage = addUsage(totals.usage, reported);
    },
  };
}

/** Appends the events of every completed call to `turns`. */
export function recordingObserver(turns: RecordedTurn[]): ModelObserver {
  let current: RecordedTurn = [];
  return {
    onStart: () => {
      current = [];
    },
    onEvent: (event) => {
      current.push(structuredClone(event));
    },
    onEnd: (ok) => {
      if (ok) turns.push(coalesceDeltas(current));
    },
  };
}

/**
 * Joins runs of consecutive text or tool-input deltas into one event. Providers
 * stream these a few characters at a time; replaying one merged delta yields
 * the same message and keeps fixtures a fraction of the size.
 */
export function coalesceDeltas(events: readonly ModelStreamEvent[]): RecordedTurn {
  const merged: RecordedTurn = [];
  for (const event of events) {
    const previous = merged[merged.length - 1];
    if (event.type === 'modelContentBlockDeltaEvent' && previous?.type === 'modelContentBlockDeltaEvent') {
      const { delta } = event;
      const before = previous.delta;
      if (delta.type === 'textDelta' && before.type === 'textDelta') {
        before.text += delta.text;
        continue;
      }
      if (delta.type === 'toolUseInputDelta' && before.type === 'toolUseInputDelta') {
        before.input += delta.input;
        continue;
      }
    }
    merged.push(event);
  }
  return merged;
}

/** Raised when a replayed run asks for more model calls than were recorded. */
export class ReplayExhaustedError extends Error {
  constructor(key: string, recorded: number) {
    super(`replay exhausted for ${key}: ${recorded} recorded call(s), but the run asked for another; re-record the fixture if the agent's behaviour changed on purpose`);
    this.name = 'ReplayExhaustedError';
  }
}

/** Model that plays back recorded calls in order, one per `stream()`. */
export class ReplayModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig;

  /** @param cursor shared by every model built for the same key, so a rebuilt model continues where the last stopped. */
  constructor(private readonly key: string, private readonly turns: readonly RecordedTurn[], private readonly cursor: { next: number }, modelId: string) {
    super();
    this.config = { modelId };
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return { ...this.config };
  }

  async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    options?.cancelSignal?.throwIfAborted();
    const turn = this.turns[this.cursor.next];
    if (turn === undefined) throw new ReplayExhaustedError(this.key, this.turns.length);
    this.cursor.next += 1;
    for (const event of turn) yield structuredClone(event);
  }
}

/** Replays a fixture: hands out {@link ReplayModel}s whose cursors persist per key. */
export function replayModels(fixture: Fixture): (key: string) => Model<BaseModelConfig> {
  const cursors = new Map<string, { next: number }>();
  return (key) => {
    let cursor = cursors.get(key);
    if (!cursor) {
      cursor = { next: 0 };
      cursors.set(key, cursor);
    }
    return new ReplayModel(key, fixture.streams[key] ?? [], cursor, fixture.modelId);
  };
}

/** Patterns that identify credentials; a fixture matching any of them is never written. */
const SECRET_PATTERNS: readonly RegExp[] = [/sk-ant-[A-Za-z0-9_-]{6,}/, /\bsk-[A-Za-z0-9_-]{20,}/, /x-api-key/i, /"authorization"/i, /\bBearer\s+[A-Za-z0-9._-]{10,}/];

/** Raised when a recording contains something that looks like a credential. */
export class FixtureLeakError extends Error {
  constructor(what: string) {
    super(`refusing to write fixture: it contains ${what}`);
    this.name = 'FixtureLeakError';
  }
}

/**
 * Serialises a fixture after proving it carries no credential: neither any of
 * the exact `secrets` nor anything shaped like an API key or auth header.
 *
 * @throws FixtureLeakError when a credential is found; nothing is returned.
 */
export function serializeFixture(fixture: Fixture, secrets: readonly string[]): string {
  return assertNoSecrets(`${JSON.stringify(fixture)}\n`, secrets);
}

/**
 * Returns `text` unchanged, or throws {@link FixtureLeakError} when it holds a
 * configured secret or anything shaped like a credential. Every recording
 * passes through here before it is written.
 */
export function assertNoSecrets(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (secret.length >= 8 && text.includes(secret)) throw new FixtureLeakError('a configured secret');
  }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new FixtureLeakError(`text matching ${pattern}`);
  }
  return text;
}

/** Runs several observers as one, in order. */
export function combineObservers(...observers: ModelObserver[]): ModelObserver {
  return {
    onStart: (messages, options) => {
      for (const observer of observers) observer.onStart?.(messages, options);
    },
    onEvent: (event) => {
      for (const observer of observers) observer.onEvent?.(event);
    },
    onEnd: (ok) => {
      for (const observer of observers) observer.onEnd?.(ok);
    },
  };
}
