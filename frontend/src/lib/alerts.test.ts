// Proves which alerts the navigation counts, and that every alert links to where to look into it.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alertLinks, alertWindow, readTraceWindow, traceWindowHref, unacknowledgedAlerts } from './alerts.ts';
import type { Alert } from './api.ts';

function alert(overrides: Partial<Alert> = {}): Alert {
  return {
    id: 'a-1',
    ruleId: 'r-1',
    ruleName: 'Model spend',
    severity: 'warning',
    status: 'active',
    message: '$0.0001 of model spend in the last 3600s',
    details: null,
    triggeredAt: '2026-12-14T10:00:00.000Z',
    resolvedAt: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    ...overrides,
  };
}

describe('unacknowledgedAlerts', () => {
  it('counts active alerts nobody has acknowledged, not resolved or acknowledged ones', () => {
    const firing = alert({ id: 'firing' });
    const acknowledged = alert({ id: 'acknowledged', acknowledgedAt: '2026-12-14T10:05:00.000Z', acknowledgedBy: 'u-1' });
    const resolved = alert({ id: 'resolved', status: 'resolved', resolvedAt: '2026-12-14T10:10:00.000Z' });
    assert.deepEqual(unacknowledgedAlerts([firing, acknowledged, resolved]).map((a) => a.id), ['firing']);
  });
});

describe('alertLinks', () => {
  it('sends a spend alert to the runs of the hour it measured and the cost view', () => {
    const hrefs = alertLinks(alert({ details: JSON.stringify({ windowSeconds: 3600, threshold: 0, spentUsd: 0.0001 }) }), 'spend-burn').map((link) => link.href);
    assert.deepEqual(hrefs, ['/app/traces?from=2026-12-14T09%3A00%3A00.000Z&to=2026-12-14T10%3A00%3A00.000Z', '/app/admin/cost']);
  });

  it('sends a run alert without a readable window to every run', () => {
    assert.deepEqual(alertLinks(alert({ details: 'not json' }), 'error-rate').map((link) => link.href), ['/app/traces']);
    assert.deepEqual(alertLinks(alert({ details: JSON.stringify({ windowSeconds: 60 }), triggeredAt: 'soon' }), 'latency').map((link) => link.href), ['/app/traces']);
  });

  it('sends a release alert to each release its details name, once', () => {
    const details = JSON.stringify({ threshold: 0.8, regressed: [{ releaseId: 'rel-aaaaaaaa1', score: 0.4 }, { releaseId: 'rel-aaaaaaaa1', score: 0.4 }, { releaseId: 'rel-bbbbbbbb2', score: 0.5 }] });
    assert.deepEqual(alertLinks(alert({ details }), 'eval-regression').map((link) => link.href), ['/app/releases/rel-aaaaaaaa1', '/app/releases/rel-bbbbbbbb2']);
  });

  it('sends an approval-window alert to the vote page of each waiting release', () => {
    const details = JSON.stringify({ windowSeconds: 60, waiting: [{ releaseId: 'rel-1', inReviewSince: '2026-12-14T09:00:00.000Z' }] });
    assert.deepEqual(alertLinks(alert({ details }), 'approval-window').map((link) => link.href), ['/app/approvals/rel-1']);
  });

  it('falls back to a list page when the details are unreadable, and to the rules when the rule is gone', () => {
    assert.deepEqual(alertLinks(alert({ details: 'not json' }), 'canary-drift').map((link) => link.href), ['/app/releases']);
    assert.deepEqual(alertLinks(alert(), undefined).map((link) => link.href), ['/app/alerts/rules']);
  });
});

describe('alertWindow', () => {
  it('ends the window when the alert fired and starts it windowSeconds before', () => {
    assert.deepEqual(alertWindow(alert({ details: JSON.stringify({ windowSeconds: 60, threshold: 1 }) })), { from: '2026-12-14T09:59:00.000Z', to: '2026-12-14T10:00:00.000Z' });
  });

  it('has no window when the details record none', () => {
    assert.equal(alertWindow(alert({ details: JSON.stringify({ threshold: 1, waitedSeconds: 30 }) })), null);
    assert.equal(alertWindow(alert({ details: JSON.stringify({ windowSeconds: -5 }) })), null);
  });
});

describe('readTraceWindow', () => {
  it('reads back the window a trace link carries', () => {
    const window = { from: '2026-12-14T09:00:00.000Z', to: '2026-12-14T10:00:00.000Z' };
    const href = traceWindowHref(window);
    assert.deepEqual(readTraceWindow(new URL(href, 'http://console.test').searchParams), window);
  });

  it('ignores a missing, unreadable or reversed window', () => {
    assert.equal(readTraceWindow(new URLSearchParams('from=2026-12-14T09:00:00Z')), null);
    assert.equal(readTraceWindow(new URLSearchParams('from=yesterday&to=2026-12-14T09:00:00Z')), null);
    assert.equal(readTraceWindow(new URLSearchParams('from=2026-12-14T10:00:00Z&to=2026-12-14T09:00:00Z')), null);
  });
});
