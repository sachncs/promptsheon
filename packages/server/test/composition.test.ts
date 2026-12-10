import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { EvalRun } from '@promptsheon/shared';
import { buildCostCap, buildLlmRouter, buildReleaseService } from '../src/composition.js';
import { DEFAULT_COST_CAPS } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';
import { checkCostCap } from '../src/hardening/cost-caps.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest } from './helpers/manifest.js';
import { ScriptedAdapter } from './helpers/scripted-adapter.js';
import { HARNESS_ORG, adapterNode, buildExecutorHarness } from './helpers/executor-harness.js';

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

  it('blocks an over-cap node when the executor runs with the production cost cap', async () => {
    const config = { ...buildTestConfig(), costCaps: { perInvocationUsd: 0.01, orgDailyUsd: 100, capabilityDailyUsd: 100 } };
    const adapter = new ScriptedAdapter([{ text: 'never', costUsd: 0.1 }]);
    const base = adapterNode('a');
    const node = { ...base, manifest: { ...base.manifest, model: { ...base.manifest.model, modelId: 'claude-haiku-5-5', maxTokens: 1_000_000 } } };
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: adapter, costCap: buildCostCap(config, db) });

    const trace = await executor.execute('hash', buildManifest([node]), { executionId: 'e1', inputs: {}, organizationId: HARNESS_ORG });

    expect(trace.status).toBe('failed');
    expect(kinds()).toContain('cost_cap_blocked');
  });

  it("charges each run's spend to the run's organization", async () => {
    const config = { ...buildTestConfig(), costCaps: { perInvocationUsd: 1, orgDailyUsd: 100, capabilityDailyUsd: 100 } };
    const costCap = buildCostCap(config, db);
    const adapter = new ScriptedAdapter([{ text: 'a', costUsd: 0.002 }, { text: 'b', costUsd: 0.003 }]);
    const { executor } = buildExecutorHarness({ modelAdapter: adapter, costCap });

    await executor.execute('hash', buildManifest([adapterNode('a')]), { executionId: 'e-a', inputs: {}, organizationId: 'org-a' });
    await executor.execute('hash', buildManifest([adapterNode('a')]), { executionId: 'e-b', inputs: {}, organizationId: 'org-b' });

    expect(costCap.ledger.todayUsed('org-a')).toBeCloseTo(0.002, 10);
    expect(costCap.ledger.todayUsed('org-b')).toBeCloseTo(0.003, 10);
    expect(costCap.ledger.todayUsed('unknown')).toBe(0);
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

  it('passes the unpriced-model opt-out through to the router', () => {
    const optOut = (llm: Partial<Parameters<typeof buildTestConfig>[0]>) =>
      (buildLlmRouter(buildTestConfig(llm)) as unknown as { allowUnpricedModels: boolean }).allowUnpricedModels;
    expect(optOut({})).toBe(false);
    expect(optOut({ allowUnpricedModels: true })).toBe(true);
  });

  it('refuses to promote a release whose newest evaluation failed after an earlier pass', () => {
    const run = (id: string, status: EvalRun['status'], startedAt: string, score: number): EvalRun => ({
      id, releaseId: 'r1', datasetId: 'd', scorer: 's', score, passed: 0, failed: 0, total: 1, status, startedAt, finishedAt: startedAt,
    });
    const build = (runs: EvalRun[]) => buildReleaseService({
      release: { findByIdInOrg: () => ({ id: 'r1', status: 'review', createdBy: 'alice', manifest: '{}' }) },
      manifest: {
        computeManifestHash: () => 'h',
        findApprovals: () => ['bob', 'carol'].map((userId) => ({ userId, vote: 'approve', comment: '', createdAt: '' })),
      },
      eval: { findRunsByReleaseIdInOrg: () => runs },
      signingKey: { findByIdInOrg: () => null },
    } as never, { append: () => undefined } as never);
    const request = { releaseId: 'r1', organizationId: 'o1', to: 'approved', actorId: 'bob' } as const;
    const pass = run('old', 'passed', '2026-01-01T00:00:00Z', 0.95);
    const fail = run('new', 'failed', '2026-01-02T00:00:00Z', 0.2);

    expect(() => build([pass, fail]).transition(request)).toThrow(/passing evaluation run is required/);
    expect(() => build([fail, pass]).transition(request)).toThrow(/passing evaluation run is required/);
    // Passing evaluation clears the evaluation gate; the next gate (signature) is what stops it.
    expect(() => build([pass]).transition(request)).toThrow(/operator signature/);
  });
});
