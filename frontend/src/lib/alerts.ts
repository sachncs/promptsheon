/**
 * How the console shows firing alerts: which ones still need someone, and where each one
 * leads to look into what fired it. The server's alert evaluator (`alert-evaluator.ts`)
 * records each breach's measurement as the alert's `details` JSON, keyed by the rule's type.
 */

import { z } from 'zod';
import type { Alert } from './api.ts';

/** The page listing the organization's firing alerts. */
export const ACTIVE_ALERTS_HREF = '/app/alerts/active';

/** TanStack Query key of the organization's active alerts, shared by the sidebar, control plane and alerts page. */
export const ACTIVE_ALERTS_QUERY_KEY = ['alerts', 'active'] as const;

/** How often active alerts are read again: the server evaluates its rules once a minute. */
export const ALERT_POLL_MS = 60_000;

/** Most release links one alert shows; the rest are on the releases page. */
const MAX_RELEASE_LINKS = 5;

/** A place to look into an alert. */
export interface AlertLink {
  readonly label: string;
  readonly href: string;
}

/** Active alerts nobody has acknowledged yet: the ones the navigation counts. */
export function unacknowledgedAlerts(alerts: readonly Alert[]): Alert[] {
  return alerts.filter((alert) => alert.status === 'active' && alert.acknowledgedAt === null);
}

const ReleaseEntriesSchema = z.array(z.object({ releaseId: z.string().min(1) }));
const ReleaseDetailsSchema = z.object({
  regressed: ReleaseEntriesSchema.optional(),
  drifted: ReleaseEntriesSchema.optional(),
  waiting: ReleaseEntriesSchema.optional(),
});

/** The release ids an alert's details name, in order and without repeats. */
function releaseIdsOf(details: string | null): string[] {
  if (!details) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(details) as unknown;
  } catch {
    return [];
  }
  const parsed = ReleaseDetailsSchema.safeParse(raw);
  if (!parsed.success) return [];
  const entries = [...(parsed.data.regressed ?? []), ...(parsed.data.drifted ?? []), ...(parsed.data.waiting ?? [])];
  return [...new Set(entries.map((entry) => entry.releaseId))];
}

const TRACES: AlertLink = { label: 'Runs and their cost (Traces)', href: '/app/traces' };
const COST: AlertLink = { label: 'Cost & analytics', href: '/app/admin/cost' };
const EVIDENCE: AlertLink = { label: 'Execution evidence', href: '/app/evidence' };
const OPERATIONS: AlertLink = { label: 'Job queue (Operations)', href: '/app/operations' };
const RULES: AlertLink = { label: 'Alert rules', href: '/app/alerts/rules' };

const WindowDetailsSchema = z.object({ windowSeconds: z.number().int().positive() });

/** The trace list's query parameter naming the start of the time window it shows. */
export const TRACE_WINDOW_FROM_PARAM = 'from';
/** The trace list's query parameter naming the end of the time window it shows. */
export const TRACE_WINDOW_TO_PARAM = 'to';

/** A span of time a list of runs is narrowed to, both ends ISO-8601 instants, `from` before `to`. */
export interface TraceWindow {
  readonly from: string;
  readonly to: string;
}

/**
 * The window a run-level alert measured: the `windowSeconds` its details record, ending when it
 * fired. Null when the details name no window or the firing time is unreadable.
 */
export function alertWindow(alert: Pick<Alert, 'details' | 'triggeredAt'>): TraceWindow | null {
  const firedMs = Date.parse(alert.triggeredAt);
  if (!alert.details || Number.isNaN(firedMs)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(alert.details) as unknown;
  } catch {
    return null;
  }
  const parsed = WindowDetailsSchema.safeParse(raw);
  if (!parsed.success) return null;
  return { from: new Date(firedMs - parsed.data.windowSeconds * 1000).toISOString(), to: new Date(firedMs).toISOString() };
}

/** The trace list narrowed to `window`. */
export function traceWindowHref(window: TraceWindow): string {
  const query = new URLSearchParams({ [TRACE_WINDOW_FROM_PARAM]: window.from, [TRACE_WINDOW_TO_PARAM]: window.to });
  return `/app/traces?${query.toString()}`;
}

/**
 * The window a trace list URL asks for, from its `from` and `to` parameters. Null unless both
 * are readable instants with `from` not after `to`, so a hand-edited URL shows every run.
 */
export function readTraceWindow(params: { get(name: string): string | null }): TraceWindow | null {
  const from = params.get(TRACE_WINDOW_FROM_PARAM);
  const to = params.get(TRACE_WINDOW_TO_PARAM);
  if (!from || !to) return null;
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || fromMs > toMs) return null;
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

/** The runs an alert measured, when its window is known; the whole trace list otherwise. */
function tracesOf(alert: Pick<Alert, 'details' | 'triggeredAt'>): AlertLink {
  const window = alertWindow(alert);
  return window ? { label: 'Runs in the alert window (Traces)', href: traceWindowHref(window) } : TRACES;
}

/**
 * Where to look into `alert`, which a rule of `ruleType` raised (undefined when the rule is
 * gone): the runs in the window it measured (and the spend view) for run-level rules, and
 * the releases it names for release-level ones. Always at least one link.
 */
export function alertLinks(alert: Pick<Alert, 'details' | 'triggeredAt'>, ruleType: string | undefined): AlertLink[] {
  switch (ruleType) {
    case 'spend-burn':
      return [tracesOf(alert), COST];
    case 'error-rate':
    case 'latency':
      return [tracesOf(alert)];
    case 'watchdog-trip':
    case 'context-loss':
      return [EVIDENCE, tracesOf(alert)];
    case 'queue-age':
      return [OPERATIONS];
    case 'eval-regression':
    case 'canary-drift':
    case 'approval-window': {
      const page = ruleType === 'approval-window' ? 'approvals' : 'releases';
      const releases = releaseIdsOf(alert.details).slice(0, MAX_RELEASE_LINKS).map((releaseId) => ({
        label: `Release ${releaseId.slice(0, 8)}`,
        href: `/app/${page}/${encodeURIComponent(releaseId)}`,
      }));
      return releases.length > 0 ? releases : [{ label: 'Releases', href: '/app/releases' }];
    }
    default:
      return [RULES];
  }
}
