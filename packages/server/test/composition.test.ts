import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { EvalRun } from '@promptsheon/shared';
import { buildCostCap, buildLlmRouter } from '../src/composition.js';
import { DEFAULT_COST_CAPS } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';
import { checkCostCap } from '../src/hardening/cost-caps.js';
import { createReleaseEvaluationGate } from '../src/application/release-evaluation.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';

describe('production composition', () => {
  let db: Database.Database;
  beforeEach(() => { db = buildTestDb(); });
  afterEach(() => { db.close(); });

  it('applies the documented default caps when the config sets none', () => {
    const cap = buildCostCap(buildTestConfig(), db);
    expect(cap).toMatchObject(DEFAULT_COST_CAPS);
  });

  it('enforces configured caps against spend persisted in the database', () => {
    const config = { ...buildTestConfig(), costCaps: { perInvocationUsd: 1, orgDailyUsd: 2, capabilityDailyUsd: 2 } };
    const cap = buildCostCap(config, db);
    const call = { orgId: 'o1', capabilityId: 'c1', estimatedCostUsd: 0.5, config: cap };

    expect(checkCostCap(call).allowed).toBe(true);
    expect(checkCostCap({ ...call, estimatedCostUsd: 1.5 }).allowed).toBe(false);

    cap.ledger.record('o1', 'c1', 1.8);
    // A second cap built over the same database sees the earlier spend.
    const restarted = buildCostCap(config, db);
    expect(checkCostCap({ ...call, config: restarted }).allowed).toBe(false);
  });

  it('rejects a non-positive cost cap at startup', () => {
    const base = buildTestConfig();
    const config = { ...base, server: { ...base.server, frontendPath: './frontend' }, costCaps: { perInvocationUsd: 0, orgDailyUsd: 1, capabilityDailyUsd: 1 } };
    expect(() => validateConfig(config)).toThrow(/PROMPTSHEON_COST_PER_INVOCATION_USD/);
  });

  it('builds a router from the configured timeout and retry budget', () => {
    const router = buildLlmRouter(buildTestConfig({ timeoutMs: 4_321, maxRetries: 2 })) as unknown as {
      timeoutMs: number;
      retry: { maxAttempts: number };
    };
    expect(router.timeoutMs).toBe(4_321);
    expect(router.retry.maxAttempts).toBe(3);
  });

  it('refuses to promote a release whose newest evaluation failed after an earlier pass', () => {
    const run = (id: string, status: EvalRun['status'], startedAt: string, score: number): EvalRun => ({
      id, releaseId: 'r1', datasetId: 'd', scorer: 's', score, passed: 0, failed: 0, total: 1, status, startedAt, finishedAt: startedAt,
    });
    const runs = [run('old', 'passed', '2026-01-01T00:00:00Z', 0.95), run('new', 'failed', '2026-01-02T00:00:00Z', 0.2)];
    const gate = createReleaseEvaluationGate({ findRunsByReleaseIdInOrg: () => runs });
    expect(gate.hasPassingEvaluation('r1', 'o1')).toBe(false);
  });
});
