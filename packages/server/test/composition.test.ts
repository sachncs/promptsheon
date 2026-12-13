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
import { HARNESS_ORG, buildExecutorHarness, claudeAdapter, claudeNode } from './helpers/executor-harness.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';

const ANSWER_OK = 'Reply with the single word ok.';

describe('production composition', () => {
  let db: Database.Database;
  let replay: ClaudeReplay;
  beforeEach(async () => {
    db = buildTestDb();
    replay = await startClaude('composition');
  });
  afterEach(async () => {
    db.close();
    await replay.close();
  });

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
    // A million output tokens is estimated at $0.50, far over the $0.01 cap, so Claude is never asked.
    const node = claudeNode('a', ANSWER_OK, { maxTokens: 1_000_000 });
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: claudeAdapter(replay), costCap: buildCostCap(config, db) });

    const trace = await executor.execute('hash', buildManifest([node]), { executionId: 'e1', inputs: {}, organizationId: HARNESS_ORG });

    expect(trace.status).toBe('failed');
    expect(kinds()).toContain('cost_cap_blocked');
    expect(replay.requests).toHaveLength(0);
  });

  it("charges each run's spend to the run's organization", async () => {
    const config = { ...buildTestConfig(), costCaps: { perInvocationUsd: 1, orgDailyUsd: 100, capabilityDailyUsd: 100 } };
    const costCap = buildCostCap(config, db);
    const { executor } = buildExecutorHarness({ modelAdapter: claudeAdapter(replay), costCap });
    const manifest = buildManifest([claudeNode('a', ANSWER_OK, { maxTokens: 16 })]);

    const runA = await executor.execute('hash', manifest, { executionId: 'e-a', inputs: { n: 1 }, organizationId: 'org-a' });
    const runB = await executor.execute('hash', manifest, { executionId: 'e-b', inputs: { n: 2 }, organizationId: 'org-b' });

    expect(runA.totalCost).toBeGreaterThan(0);
    expect(runB.totalCost).toBeGreaterThan(0);
    expect(costCap.ledger.todayUsed('org-a')).toBeCloseTo(runA.totalCost, 12);
    expect(costCap.ledger.todayUsed('org-b')).toBeCloseTo(runB.totalCost, 12);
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

  it('uses a provider key saved after startup without a restart', async () => {
    const config = buildTestConfig({ credentials: {} });
    const router = buildLlmRouter(config);
    const request = { provider: 'anthropic', model: CLAUDE_MODEL_ID, prompt: 'Reply with the single word ok.', temperature: 0, maxTokens: 16 } as const;
    await expect(router.complete(request)).rejects.toThrow(/Anthropic API key missing/);

    // Saving settings replaces the credentials object, as LlmSettingsService.hydrateConfig does.
    config.llm.credentials = { anthropicApiKey: 'replayed' };

    await expect(router.complete(request)).resolves.toMatchObject({ model: CLAUDE_MODEL_ID });
  });

  it('passes the unpriced-model opt-out through to the router', () => {
    const optOut = (llm: Partial<Parameters<typeof buildTestConfig>[0]>) =>
      (buildLlmRouter(buildTestConfig(llm)) as unknown as { allowUnpricedModels: boolean }).allowUnpricedModels;
    expect(optOut({})).toBe(false);
    expect(optOut({ allowUnpricedModels: true })).toBe(true);
  });

  it('refuses to promote a release whose newest evaluation failed after an earlier pass', () => {
    const run = (id: string, status: EvalRun['status'], startedAt: string, score: number): EvalRun => ({
      id, releaseId: 'r1', datasetId: 'd', source: 'release', scorer: 's', score, passed: 0, failed: 0, total: 1, status, startedAt, finishedAt: startedAt, startedBy: null, error: null,
    });
    const build = (runs: EvalRun[]) => buildReleaseService({
      release: { findByIdInOrg: () => ({ id: 'r1', capabilityId: 'c1', status: 'review', createdBy: 'alice', manifest: '{}' }) },
      manifest: {
        computeManifestHash: () => 'h',
        findApprovals: () => ['bob', 'carol'].map((userId) => ({ userId, vote: 'approve', comment: '', createdAt: '' })),
      },
      membership: { findOrgRole: () => 'approver' },
      eval: { findRunsByReleaseIdInOrg: () => runs },
      dataset: { findByCapabilityIdInOrg: () => [{ id: 'd' }] },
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
