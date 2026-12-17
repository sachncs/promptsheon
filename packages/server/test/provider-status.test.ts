import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { DEFAULT_LLM_PROVIDER } from '@promptsheon/shared';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CONNECTION_TEST_MAX_TOKENS, CONNECTION_TEST_PROMPT, ProviderStatusService } from '../src/application/provider-status-service.js';
import { LlmSettingsService } from '../src/application/llm-settings-service.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { LlmRouter } from '../src/llm/router.js';
import { platformOperatorCheck } from '../src/middleware/admin.js';
import { evidenceModelCallObserver } from '../src/observability/model-call-observer.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
import { CONNECTION_TEST_CAPABILITY, ModelCallHistoryRepo } from '../src/repos/model-call-history.js';
import { MembershipRepo, OrgRepo } from '../src/repos/org.js';
import { SystemConfigRepo } from '../src/repos/system-config.js';
import { TraceRepo } from '../src/repos/trace.js';
import { UserRepo } from '../src/repos/user.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerProviderStatusRoutes } from '../src/routes/provider-status.js';
import { registerSettingsRoutes } from '../src/routes/settings.js';
import { SettingsResolver } from '../src/settings/resolver.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import { testOrgContext } from './helpers/org-context.js';

/** A placeholder key: the replay endpoint never forwards it, and no response may ever contain it. */
const STORED_KEY = 'sk-ant-provider-status-test-key-000000';

describe('provider status and connection test', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let replay: ClaudeReplay;
  let operatorOrgId: string;
  let tenantOrgId: string;
  let ledger: SqliteCostLedger;
  let evidence: EvidenceRepo;
  let traces: TraceRepo;
  let settings: SettingsResolver;
  let llmSettings: LlmSettingsService;

  /** Starts the routes over a replay endpoint of `suite`'s recorded exchanges. */
  async function start(suite: string, options: { perInvocationUsd?: number; defaultModel?: string } = {}): Promise<void> {
    replay = await startClaude(suite);
    const config = buildTestConfig({ defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: options.defaultModel ?? CLAUDE_MODEL_ID, baseUrls: { anthropic: replay.url } });
    await llmSettings.hydrateConfig(config);
    const router = new LlmRouter(undefined, undefined, undefined, {
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      configured: () => ({ credentials: config.llm.credentials, baseUrls: config.llm.baseUrls }),
    });
    const recorder = { record: (input: Parameters<EvidenceRepo['append']>[0]) => void evidence.append(input), flush: async () => undefined };
    const spend = new SpendGate({ perInvocationUsd: options.perInvocationUsd ?? 1, orgDailyUsd: 10, capabilityDailyUsd: 10, ledger }, { observer: evidenceModelCallObserver(recorder) });
    const service = new ProviderStatusService({ settings: llmSettings, router, spend, history: new ModelCallHistoryRepo(db), evidence: recorder });
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      const tenant = request.headers['x-test-org'] === 'tenant';
      request.orgContext = testOrgContext(tenant ? tenantOrgId : operatorOrgId, request.headers['x-test-role'] === 'editor' ? 'editor' : 'admin');
    });
    const platformOperator = platformOperatorCheck(() => operatorOrgId, (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId));
    registerProviderStatusRoutes(app, { service, platformOperator });
    registerSettingsRoutes(app, settings, { platformOperator });
    await app.ready();
  }

  beforeEach(async () => {
    db = buildTestDb();
    const orgs = new OrgRepo(db);
    const users = new UserRepo(db);
    const memberships = new MembershipRepo(db);
    const operatorOrg = orgs.create({ name: 'Operator', slug: 'operator' });
    const admin = users.createInOrg({ email: 'admin@example.test', name: 'Ada Admin', role: 'admin' }, operatorOrg.id);
    memberships.addOrgMember(operatorOrg.id, admin.id, 'admin');
    operatorOrgId = operatorOrg.id;
    tenantOrgId = orgs.create({ name: 'Tenant', slug: 'tenant' }).id;
    settings = new SettingsResolver({}, {}, new SystemConfigRepo(db));
    llmSettings = new LlmSettingsService(settings, new VaultRepo(db, new LocalKms(db)), users, memberships);
    await llmSettings.save({ provider: 'anthropic', model: CLAUDE_MODEL_ID, apiKey: STORED_KEY });
    ledger = new SqliteCostLedger(db);
    evidence = new EvidenceRepo(db);
    traces = new TraceRepo(db);
  });

  afterEach(async () => {
    await app.close();
    await replay.close();
    db.close();
  });

  const status = (headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/api/provider/status', headers });
  const test = (headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/api/provider/test', headers });

  it('names the provider and model and says the key is stored, never the key or its vault reference', async () => {
    await start('smoke-dist');

    const response = await status();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ provider: 'anthropic', model: CLAUDE_MODEL_ID, keyStored: true, customBaseUrl: null, lastCall: null });
    expect(response.body).not.toContain(STORED_KEY);
    expect(response.body).not.toContain('vault://');
  });

  it('keeps provider keys out of the settings list and reads them as missing', async () => {
    await start('smoke-dist');

    const list = await app.inject({ method: 'GET', url: '/api/settings' });
    const one = await app.inject({ method: 'GET', url: '/api/settings/llm.anthropicApiKey' });

    expect(list.statusCode).toBe(200);
    expect(list.json<Array<{ key: string }>>().map((setting) => setting.key)).toEqual(expect.arrayContaining(['llm.provider', 'llm.model']));
    expect(list.body).not.toContain('vault://');
    expect(list.body).not.toContain('llm.anthropicApiKey');
    expect(one.statusCode).toBe(404);
  });

  it('tests the connection with one minimal call, booked in the cost ledger, and the status then shows it', async () => {
    await start('smoke-dist');

    const response = await test();

    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({ outcome: 'succeeded', provider: 'anthropic', model: CLAUDE_MODEL_ID, reachedProvider: true, message: null, errorKind: null });
    expect(result.costUsd).toBeGreaterThan(0);
    expect(response.body).not.toContain(STORED_KEY);
    // Exactly one request, the onboarding probe's shape: `ping` with a 16-token budget.
    expect(replay.requests.map((request) => request.body)).toEqual([
      { model: CLAUDE_MODEL_ID, max_tokens: CONNECTION_TEST_MAX_TOKENS, messages: [{ role: 'user', content: CONNECTION_TEST_PROMPT }] },
    ]);
    expect(ledger.todayUsed(operatorOrgId, CONNECTION_TEST_CAPABILITY)).toBeCloseTo(result.costUsd, 10);

    const after = (await status()).json();
    expect(after.lastCall).toMatchObject({ outcome: 'succeeded', model: CLAUDE_MODEL_ID, source: 'connection-test', detail: null });
  });

  it('reports a call the provider refuses as a failed test, says why, and the status shows the failure', async () => {
    // A library without the probe's exchange answers 501, as the browser suite's endpoint does for an unrecorded call.
    await start('claude-replay');

    const response = await test();

    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result).toMatchObject({ outcome: 'failed', reachedProvider: true, errorKind: 'unsupported', costUsd: 0 });
    expect(result.message).toMatch(/501/);
    expect(response.body).not.toContain(STORED_KEY);
    expect(ledger.todayUsed(operatorOrgId)).toBe(0);

    const after = (await status()).json();
    expect(after.lastCall).toMatchObject({ outcome: 'failed', source: 'connection-test', model: CLAUDE_MODEL_ID });
    expect(after.lastCall.detail).toMatch(/501/);
  });

  it('reports a test the cost caps refuse without calling the provider', async () => {
    await start('smoke-dist', { perInvocationUsd: 0 });

    const result = (await test()).json();

    expect(result).toMatchObject({ outcome: 'failed', reachedProvider: false, errorKind: 'cost_cap', costUsd: 0 });
    expect(replay.requests).toHaveLength(0);
  });

  it('refuses a test when no model provider is configured', async () => {
    await settings.delete('llm.provider', 'test');
    // An environment that names no model either: nothing at all to call.
    await start('smoke-dist', { defaultModel: '' });

    const response = await test();

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'PROVIDER_NOT_CONFIGURED' } });
    expect(replay.requests).toHaveLength(0);
  });

  it('is for platform operators only: another organization\'s admin and an editor are refused, and nothing is spent', async () => {
    await start('smoke-dist');

    const refused = [
      await status({ 'x-test-org': 'tenant' }),
      await test({ 'x-test-org': 'tenant' }),
      await status({ 'x-test-role': 'editor' }),
      await test({ 'x-test-role': 'editor' }),
    ];

    expect(refused.map((response) => response.statusCode)).toEqual([403, 403, 403, 403]);
    expect(refused[0]?.json()).toMatchObject({ error: { code: 'OPERATOR_ONLY' } });
    expect(replay.requests).toHaveLength(0);
  });

  it('reads the newest model call from runs too: a failed model step of a run is the latest news', async () => {
    await start('smoke-dist');
    evidence.append({ eventType: 'model.called', occurredAt: '2026-12-01T10:00:00.000Z', organizationId: operatorOrgId, correlationId: 'c-1', executionId: 'e-1', payload: { model: CLAUDE_MODEL_ID, costUsd: 0.001 } });
    const run = traces.startRun({ organizationId: operatorOrgId, name: 'run' });
    const span = traces.addSpan({ traceRunId: run.id, name: 'llm:node', kind: 'llm', attributes: { model: CLAUDE_MODEL_ID } });
    traces.finishSpan(span.id, { status: 'error', endTime: '2026-12-01T11:00:00.000Z' });
    // Another organization's newer success is not this organization's news.
    evidence.append({ eventType: 'model.called', occurredAt: '2026-12-01T12:00:00.000Z', organizationId: tenantOrgId, correlationId: 'c-2', payload: { model: CLAUDE_MODEL_ID, usageReported: true } });

    const { lastCall } = (await status()).json();

    expect(lastCall).toEqual({ outcome: 'failed', at: '2026-12-01T11:00:00.000Z', model: CLAUDE_MODEL_ID, source: 'run', detail: expect.any(String) });
  });

  it('does not count a call the spend gate refused or settled without usage as a success', async () => {
    await start('smoke-dist');
    evidence.append({ eventType: 'model.called', occurredAt: '2026-12-01T10:00:00.000Z', organizationId: operatorOrgId, correlationId: 'c-1', payload: { model: CLAUDE_MODEL_ID, outcome: 'refused', usageReported: false } });

    expect((await status()).json().lastCall).toBeNull();
  });
});
