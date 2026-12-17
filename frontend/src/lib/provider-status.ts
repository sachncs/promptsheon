/**
 * The settings page's provider card: what `GET /api/provider/status` and
 * `POST /api/provider/test` answer, and how the card words them. The server
 * never answers with the key or the vault reference it is kept under.
 */

import { z } from 'zod';
import type { StatusKind } from '../components/brand/status-pill.tsx';

const LastModelCallSchema = z.object({
  outcome: z.enum(['succeeded', 'failed']),
  at: z.string(),
  model: z.string().nullable(),
  source: z.enum(['run', 'model-call', 'connection-test']),
  detail: z.string().nullable(),
});

/** The newest model call of the caller's organization. */
export type LastModelCall = z.infer<typeof LastModelCallSchema>;

/** What `GET /api/provider/status` answers. */
export const ProviderStatusSchema = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
  keyStored: z.boolean(),
  customBaseUrl: z.string().nullable(),
  lastCall: LastModelCallSchema.nullable(),
});

/** The install's model provider as the card shows it. */
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

/** What `POST /api/provider/test` answers: a failure is an answer too, not an error. */
export const ConnectionTestResultSchema = z.object({
  outcome: z.enum(['succeeded', 'failed']),
  provider: z.string(),
  model: z.string(),
  at: z.string(),
  latencyMs: z.number(),
  costUsd: z.number(),
  reachedProvider: z.boolean(),
  message: z.string().nullable(),
  errorKind: z.string().nullable(),
});

/** What one connection test found. */
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  bedrock: 'AWS Bedrock',
  custom: 'Custom endpoint',
};

/** A provider's name as people say it; an unknown one is shown as stored. */
export function providerName(provider: string | null): string {
  if (provider === null) return 'No provider';
  return PROVIDER_NAMES[provider] ?? provider;
}

const SOURCE_PHRASES: Readonly<Record<LastModelCall['source'], string>> = {
  run: 'a run',
  'model-call': 'a model call',
  'connection-test': 'a connection test',
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long ago `at` was, in the largest whole unit: "just now", "5 minutes ago", "2 days ago". */
export function timeAgo(at: string, nowMs: number): string {
  const elapsed = Math.max(0, nowMs - Date.parse(at));
  const count = (unitMs: number, unit: string): string => {
    const whole = Math.floor(elapsed / unitMs);
    return `${whole} ${unit}${whole === 1 ? '' : 's'} ago`;
  };
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return count(MINUTE_MS, 'minute');
  if (elapsed < DAY_MS) return count(HOUR_MS, 'hour');
  return count(DAY_MS, 'day');
}

/** The pill the card shows for a provider's connection, and the sentence beneath it. */
export interface ConnectionSummary {
  kind: StatusKind;
  label: string;
  detail: string;
}

/**
 * How the card sums up the connection: no key stored, no call yet, or how the
 * newest call went. The newest of the last recorded call and a test made on
 * this page wins, so a test's outcome shows at once.
 */
export function connectionSummaryOf(status: ProviderStatus, test: ConnectionTestResult | null, nowMs: number): ConnectionSummary {
  if (!status.keyStored) {
    return { kind: 'warning', label: 'No key stored', detail: 'Add a key to connect the provider; until then every model call fails.' };
  }
  const tested: LastModelCall | null = test === null
    ? null
    : { outcome: test.outcome, at: test.at, model: test.model, source: 'connection-test', detail: test.message };
  const last = [status.lastCall, tested].reduce<LastModelCall | null>(
    (newest, call) => (call !== null && (newest === null || Date.parse(call.at) >= Date.parse(newest.at)) ? call : newest),
    null,
  );
  if (last === null) {
    return { kind: 'neutral', label: 'Not called yet', detail: 'No model call has been made yet. Test the connection to check the key.' };
  }
  const when = `${SOURCE_PHRASES[last.source]}, ${timeAgo(last.at, nowMs)}`;
  if (last.outcome === 'succeeded') return { kind: 'active', label: 'Connected', detail: `The last call succeeded (${when}).` };
  return { kind: 'rejected', label: 'Failing', detail: `The last call failed (${when})${last.detail ? `: ${last.detail}` : '.'}` };
}
