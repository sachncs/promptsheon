import type Database from 'better-sqlite3';
import type { AlertRuleType } from '@promptsheon/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertEvaluator, DEFAULT_ALERT_WINDOW_SECONDS } from '../src/application/alert-evaluator.js';
import { AlertSignalRepo } from '../src/repos/alert-signal.js';
import { AlertRepo } from '../src/repos/alert.js';
import { EvalRepo } from '../src/repos/eval.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { AlertRuleMonitor } from '../src/scheduler/alert-rule-monitor.js';
import { buildTestDb } from './helpers/db.js';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();

let db: Database.Database;
let alerts: AlertRepo;
type LogCall = (data: Record<string, unknown>, message: string) => void;
let logger: { warn: ReturnType<typeof vi.fn<LogCall>>; error: ReturnType<typeof vi.fn<LogCall>> };
let evaluator: AlertEvaluator;

function seedOrganization(suffix: string): string {
  db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')").run(`org-${suffix}`, suffix, suffix);
  db.prepare("INSERT INTO workspaces (id, name, organization, created_at, updated_at, org_id) VALUES (?, ?, ?, 'now', 'now', ?)").run(`ws-${suffix}`, suffix, suffix, `org-${suffix}`);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(`proj-${suffix}`, `ws-${suffix}`, suffix);
  db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(`cap-${suffix}`, `proj-${suffix}`, suffix);
  db.prepare("INSERT INTO datasets (id, capability_id, name, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')").run(`data-${suffix}`, `cap-${suffix}`, suffix);
  return `org-${suffix}`;
}

function run(organizationId: string, status: 'success' | 'error', endedSecondsAgo: number, durationMs = 1000): void {
  const end = NOW - endedSecondsAgo * 1000;
  db.prepare('INSERT INTO trace_runs (id, organization_id, name, start_time, end_time, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), organizationId, 'run', new Date(end - durationMs).toISOString(), new Date(end).toISOString(), status);
}

function release(suffix: string, status: 'review' | 'canary' | 'active', score: number | null, sinceSecondsAgo = 0): string {
  const created = new ReleaseRepo(db).create({ capabilityId: `cap-${suffix}`, capabilityVersion: 1, capabilityVersionId: null, manifest: '{}', environment: 'prod' });
  db.prepare('UPDATE releases SET status = ?, updated_at = ? WHERE id = ?').run(status, ago(sinceSecondsAgo), created.id);
  if (score !== null) {
    db.prepare("INSERT INTO eval_runs (id, release_id, dataset_id, scorer, score, status, started_at) VALUES (?, ?, ?, 'exact', ?, ?, ?)")
      .run(crypto.randomUUID(), created.id, `data-${suffix}`, score, score >= 0.7 ? 'passed' : 'failed', ago(60));
  }
  return created.id;
}

function rule(organizationId: string, type: AlertRuleType, threshold: number, extra: { window?: number; duration?: number } = {}): string {
  return alerts.createRuleInOrg(organizationId, { name: `${type} rule`, type, severity: 'warning', threshold, window: extra.window ?? 600, duration: extra.duration ?? 0 }).id;
}

beforeEach(() => {
  db = buildTestDb();
  alerts = new AlertRepo(db);
  logger = { warn: vi.fn<LogCall>(), error: vi.fn<LogCall>() };
  evaluator = new AlertEvaluator(alerts, new AlertSignalRepo(db), new EvalRepo(db), new ReleaseRepo(db), logger);
  seedOrganization('a');
  seedOrganization('b');
});

afterEach(() => db.close());

describe('AlertEvaluator measures', () => {
  it('error-rate fires on the share of finished runs in the window that failed, and ignores older runs and other organizations', () => {
    run('org-a', 'error', 30);
    run('org-a', 'success', 30);
    run('org-a', 'error', 3600);
    run('org-b', 'error', 30);
    rule('org-a', 'error-rate', 0.4);
    const ruleQuiet = rule('org-a', 'error-rate', 0.5);

    const { fired } = evaluator.evaluate(NOW);

    expect(fired).toHaveLength(1);
    expect(fired[0]?.message).toBe('1 of 2 runs failed in the last 600s (50.0%)');
    expect(alerts.findActiveAlertForRuleInOrg(ruleQuiet, 'org-a')).toBeNull();
  });

  it('latency fires on the nearest-rank p95 duration of finished runs', () => {
    for (let index = 1; index <= 20; index += 1) run('org-a', 'success', 10, index * 100);
    rule('org-a', 'latency', 1800);
    rule('org-a', 'latency', 1900);
    // p95 of 100..2000ms is the 19th value, 1900ms.
    expect(evaluator.evaluate(NOW).fired.map((alert) => alert.message)).toEqual(['p95 run duration was 1900ms in the last 600s']);
  });

  it('queue-age fires on the oldest due job, not on one held back for a retry', () => {
    const enqueue = db.prepare("INSERT INTO execution_jobs (id, organization_id, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, available_at, created_at) VALUES (?, ?, 'ws-a', 'hash', 'h', '{}', ?, ?, ?, ?)");
    const job = (state: 'queued' | 'running', availableSecondsAgo: number) => {
      const id = crypto.randomUUID();
      enqueue.run(id, 'org-a', id, state, ago(availableSecondsAgo), ago(900));
    };
    job('queued', 90);
    job('queued', -600);
    job('running', 900);
    rule('org-a', 'queue-age', 60);
    rule('org-a', 'queue-age', 120);
    expect(evaluator.evaluate(NOW).fired.map((alert) => alert.message)).toEqual(['the oldest due job has waited 90s to start']);
  });

  it('spend-burn fires on the model spend booked in the window', () => {
    const book = db.prepare("INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at) VALUES (?, 'cap', ?, ?)");
    book.run('org-a', 0.6, NOW - 30_000);
    book.run('org-a', 0.6, NOW - 30_000);
    book.run('org-a', 5, NOW - 3_600_000);
    book.run('org-b', 5, NOW - 30_000);
    rule('org-a', 'spend-burn', 1);
    rule('org-a', 'spend-burn', 1.5);
    expect(evaluator.evaluate(NOW).fired.map((alert) => alert.message)).toEqual(['$1.2000 of model spend in the last 600s']);
  });

  it('watchdog-trip counts runs, and context-loss counts events, recorded in the window', () => {
    const evidence = new EvidenceRepo(db);
    const record = (eventType: 'watchdog.tripped' | 'context.lost', correlationId: string) => evidence.append({ eventType, organizationId: 'org-a', correlationId, payload: {} });
    record('watchdog.tripped', 'run-1');
    record('watchdog.tripped', 'run-1');
    record('watchdog.tripped', 'run-2');
    record('context.lost', 'run-1');
    rule('org-a', 'watchdog-trip', 1);
    rule('org-a', 'watchdog-trip', 2);
    rule('org-a', 'context-loss', 0);
    // Evidence is stamped with the wall clock, so it is judged as of now.
    expect(evaluator.evaluate(Date.now()).fired.map((alert) => alert.message).sort()).toEqual([
      '1 context loss event(s) in the last 600s',
      'a watchdog stopped part of 2 run(s) in the last 600s',
    ]);
  });

  it('eval-regression fires on a live release whose newest completed evaluation scored below the threshold', () => {
    const regressed = release('a', 'canary', 0.5);
    release('a', 'active', 0.9);
    release('a', 'review', 0.1);
    release('b', 'active', 0.1);
    rule('org-a', 'eval-regression', 0.7);

    const [alert] = evaluator.evaluate(NOW).fired;

    expect(JSON.parse(alert?.details ?? '{}')).toEqual({ threshold: 0.7, regressed: [{ releaseId: regressed, score: 0.5 }] });
  });

  it('canary-drift fires when a canary scores more than the threshold below the active release', () => {
    const active = release('a', 'active', 0.9);
    const canary = release('a', 'canary', 0.75);
    rule('org-a', 'canary-drift', 0.1);
    rule('org-a', 'canary-drift', 0.2);

    const { fired } = evaluator.evaluate(NOW);

    expect(fired).toHaveLength(1);
    expect(JSON.parse(fired[0]?.details ?? '{}').drifted).toEqual([{ releaseId: canary, activeReleaseId: active, canaryScore: 0.75, activeScore: 0.9, drop: expect.closeTo(0.15) }]);
  });

  it('approval-window fires on a release left in review for longer than the window, judged from its transition into review', () => {
    const stale = release('a', 'review', null, 7200);
    const fresh = release('a', 'review', null, 7200);
    // A newer transition into review restarts the wait, whatever updated_at says.
    db.prepare("INSERT INTO release_transitions (id, release_id, from_status, to_status, actor_id, created_at) VALUES (?, ?, 'draft', 'review', 'api', ?)")
      .run(crypto.randomUUID(), fresh, new Date(NOW - 60_000).toISOString().replace('T', ' ').slice(0, 19));
    rule('org-a', 'approval-window', 0, { window: 3600 });

    const [alert] = evaluator.evaluate(NOW).fired;

    expect(JSON.parse(alert?.details ?? '{}').waiting.map((entry: { releaseId: string }) => entry.releaseId)).toEqual([stale]);
  });

  it('measures over the default window when a rule sets none', () => {
    run('org-a', 'error', DEFAULT_ALERT_WINDOW_SECONDS - 10);
    run('org-a', 'error', DEFAULT_ALERT_WINDOW_SECONDS + 10);
    rule('org-a', 'error-rate', 0, { window: 0 });
    expect(evaluator.evaluate(NOW).fired[0]?.message).toBe(`1 of 1 runs failed in the last ${DEFAULT_ALERT_WINDOW_SECONDS}s (100.0%)`);
  });
});

describe('AlertEvaluator lifecycle', () => {
  it('raises one alert while a condition lasts and resolves it when the condition clears', () => {
    run('org-a', 'error', 30);
    const ruleId = rule('org-a', 'error-rate', 0, { window: 60 });

    expect(evaluator.evaluate(NOW).fired).toHaveLength(1);
    expect(evaluator.evaluate(NOW + 1000).fired).toEqual([]);
    const later = evaluator.evaluate(NOW + 120_000);

    expect(later.resolved.map((alert) => alert.ruleId)).toEqual([ruleId]);
    expect(alerts.findAlertsInOrg('org-a').map((alert) => alert.status)).toEqual(['resolved']);
  });

  it('waits until a condition has held for the rule duration', () => {
    run('org-a', 'error', 30);
    rule('org-a', 'error-rate', 0, { window: 600, duration: 120 });

    expect(evaluator.evaluate(NOW).fired).toEqual([]);
    expect(evaluator.evaluate(NOW + 60_000).fired).toEqual([]);
    expect(evaluator.evaluate(NOW + 120_000).fired).toHaveLength(1);
  });

  it('restarts the duration when the condition clears in between', () => {
    run('org-a', 'error', 30);
    rule('org-a', 'error-rate', 0, { window: 60, duration: 30 });
    evaluator.evaluate(NOW);
    // The failed run has left the 60s window: the breach is over.
    evaluator.evaluate(NOW + 60_000);
    run('org-a', 'error', -90);
    expect(evaluator.evaluate(NOW + 100_000).fired).toEqual([]);
    expect(evaluator.evaluate(NOW + 130_000).fired).toHaveLength(1);
  });

  it('skips disabled rules and logs, once, a stored rule of a type it cannot measure', () => {
    run('org-a', 'error', 30);
    const disabled = rule('org-a', 'error-rate', 0);
    alerts.updateRuleInOrg(disabled, 'org-a', { enabled: false });
    alerts.createRuleInOrg('org-a', { name: 'legacy', type: 'queue-depth', severity: 'info', threshold: 0 });

    expect(evaluator.evaluate(NOW).fired).toEqual([]);
    evaluator.evaluate(NOW);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue-depth' }), expect.stringContaining('never fires'));
  });

  it('carries on with the other rules when one rule cannot be measured', () => {
    run('org-a', 'error', 30);
    const signals = new AlertSignalRepo(db);
    const failing = new AlertEvaluator(alerts, {
      ...pick(signals),
      spendUsd: () => { throw new Error('ledger unavailable'); },
    }, new EvalRepo(db), new ReleaseRepo(db), logger);
    rule('org-a', 'spend-burn', 0);
    rule('org-a', 'error-rate', 0);

    const result = failing.evaluate(NOW);

    expect({ fired: result.fired.length, failed: result.failed }).toEqual({ fired: 1, failed: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-a' }), 'alert rule evaluation failed');
  });
});

describe('AlertRuleMonitor', () => {
  it('evaluates on start and on every period until stopped, logging what fired', () => {
    vi.useFakeTimers();
    try {
      const evaluate = vi.fn(() => ({ fired: [], resolved: [], failed: 0 }));
      const monitor = new AlertRuleMonitor({ evaluate }, logger);
      monitor.start(1000);
      monitor.start(1000);
      vi.advanceTimersByTime(2500);
      monitor.stop();
      vi.advanceTimersByTime(5000);
      expect(evaluate).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a failed pass instead of throwing out of the timer', () => {
    const monitor = new AlertRuleMonitor({ evaluate: () => { throw new Error('database is locked'); } }, logger);
    expect(() => monitor.poll()).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }), 'alert rule evaluation pass failed');
  });
});

function pick(signals: AlertSignalRepo) {
  return {
    runOutcomes: signals.runOutcomes.bind(signals),
    runDurationPercentileMs: signals.runDurationPercentileMs.bind(signals),
    oldestDueQueuedJob: signals.oldestDueQueuedJob.bind(signals),
    spendUsd: signals.spendUsd.bind(signals),
    evidenceCount: signals.evidenceCount.bind(signals),
    runsWithEvidence: signals.runsWithEvidence.bind(signals),
    releasesIn: signals.releasesIn.bind(signals),
  };
}
