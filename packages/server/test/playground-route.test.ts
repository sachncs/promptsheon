import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelTaskView } from '../src/application/model-task-service.js';
import { PlaygroundKeyUnavailableError, playgroundSweepTask } from '../src/application/playground-tasks.js';
import { CostCapExceededError, SpendGate } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache, type GatewayCallOptions, type GatewayRequest, type GatewayResponse } from '../src/llm/gateway.js';
import { ProviderError } from '../src/llm/provider-error.js';
import type { FlaggedCompletion, LlmRouter } from '../src/llm/router.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { registerTestPlayground, type PlaygroundHarness } from './helpers/playground.js';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const CUSTOM_KEY = 'sk-caller-custom-key';
const CUSTOM_URL = 'https://llm.example.test';

/** What the scripted gateway answers its next call with. */
type GatewayScript = (request: GatewayRequest, options: GatewayCallOptions) => Promise<GatewayResponse>;

function answer(content: string, costUsd = 0.001): GatewayResponse {
  return { content, provider: 'custom', model: 'test-model', promptTokens: 1, completionTokens: 1, costUsd, stopReason: 'end_turn', latencyMs: 1, cacheHit: false, usageEstimated: false };
}

/** Resolves once `signal` aborts, as a model call in flight that a cancel or shutdown stops. */
const untilAborted = (signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (!signal || signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

/** Holds a gateway call until it is stopped, after reporting nothing: as a slow provider. */
async function heldCall(request: GatewayRequest): Promise<GatewayResponse> {
  await untilAborted(request.signal);
  request.signal?.throwIfAborted();
  return answer('too late');
}

const completeBody = { prompt: 'hello', model: 'test-model', provider: 'custom', temperature: 0.2, baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY };
const sweepBody = {
  base: { prompt: 'base', model: 'test-model', provider: 'custom', baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY },
  variants: [{ prompt: 'first', temperature: 0.1 }, { prompt: 'second', temperature: 0.9 }],
};

describe('playground calls as durable model tasks', () => {
  let app: FastifyInstance;
  let playground: PlaygroundHarness;
  let caller: OrgContext;
  let script: GatewayScript;
  let calls: Array<{ request: GatewayRequest; options: GatewayCallOptions }>;

  beforeEach(async () => {
    calls = [];
    script = async (request) => answer(`answer to ${request.prompt}`);
    caller = testOrgContext(ORG, 'editor', 'starter');
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = caller;
      request.userId = caller.userId;
      done();
    });
    registerErrorHandler(app);
    playground = registerTestPlayground(app, {
      complete: (request, options = { actorId: 'unscoped' }) => {
        calls.push({ request, options });
        return script(request, options);
      },
    }, { allowPrivateNetworks: true }, [ORG, OTHER_ORG]);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await playground.stop();
  });

  const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload: payload as object, headers });
  const view = async (jobId: string): Promise<ModelTaskView> => (await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` })).json<ModelTaskView>();
  const waitFor = async (jobId: string, done: (task: ModelTaskView) => boolean): Promise<ModelTaskView> => {
    for (let poll = 0; poll < 400; poll += 1) {
      const task = await view(jobId);
      if (done(task)) return task;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`task ${jobId} never reached the expected state`);
  };
  /** Start a held completion under `Prefer: respond-async` and wait until its model call is in flight. */
  const startHeld = async (): Promise<string> => {
    script = heldCall;
    const started = await post('/api/playground/complete', completeBody, { prefer: 'respond-async' });
    expect(started.statusCode).toBe(202);
    const { jobId } = started.json<ModelTaskView>();
    await expect.poll(() => calls.length).toBe(1);
    return jobId;
  };
  /** The target a job keeps in its stored input. */
  const storedTarget = (jobId: string): Record<string, unknown> => {
    const row = playground.db.prepare('SELECT input_json FROM execution_jobs WHERE id = ?').get(jobId) as { input_json: string };
    return (JSON.parse(row.input_json) as { target: Record<string, unknown> }).target;
  };
  /** What an ended job keeps of its target: enough to show it, and no key. */
  const shownTarget = { model: 'test-model', provider: 'custom', baseUrl: CUSTOM_URL };
  /** Make the vault key that seals callers' keys from now on one that {@link retireSealingKey} can retire. */
  const useRetirableSealingKey = (): void => {
    const active = playground.vault.listKeyring().find((key) => key.active);
    if (!active) throw new Error('the test vault has no active key');
    playground.vault.rotate(active.fingerprint, 'retirable');
  };
  /** Rotate away from the key that sealed callers' keys, and purge it, so what it sealed can no longer be read. */
  const retireSealingKey = (): void => {
    const sealing = playground.vault.listKeyring().find((key) => key.active);
    if (!sealing) throw new Error('the test vault has no active key');
    playground.vault.rotate(sealing.fingerprint, 'successor');
    playground.db.prepare('DELETE FROM vault_keyring WHERE fingerprint = ?').run(sealing.fingerprint);
  };

  it('answers a completion synchronously by default, billed to the caller under the playground capability', async () => {
    const response = await post('/api/playground/complete', completeBody);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ content: 'answer to hello', costUsd: 0.001 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request).toMatchObject({ prompt: 'hello', model: 'test-model', provider: 'custom', temperature: 0.2, baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY });
    expect(calls[0]?.request.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]?.options).toEqual({ actorId: 'starter', scopeId: `${ORG}:starter`, organizationId: ORG, capabilityId: 'playground' });
    const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-complete' })).json<{ task: ModelTaskView }>().task;
    expect(latest).toMatchObject({ task: 'playground-complete', state: 'completed', startedBy: 'starter', progress: { modelCalls: 1, spentUsd: 0.001 } });
  });

  it('keeps the caller\'s API key sealed in the stored job while it waits, never in plain text', async () => {
    await playground.tasks.worker.stop();
    await post('/api/playground/sweep', sweepBody, { prefer: 'respond-async' });

    const stored = playground.db.prepare('SELECT input_json FROM execution_jobs').all() as Array<{ input_json: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.input_json).not.toContain(CUSTOM_KEY);
    const sealed = (JSON.parse(stored[0]?.input_json ?? '{}') as { target: { sealedApiKey: string } }).target.sealedApiKey;
    expect(playground.vault.unseal(sealed)).toBe(CUSTOM_KEY);
  });

  it('answers a sweep with every variant side by side, each reaching the caller\'s endpoint with its key', async () => {
    script = async (request) => {
      if (request.prompt === 'second') throw new ProviderError({ provider: 'custom', kind: 'server_error', message: 'upstream broke', statusCode: 500 });
      return answer(`answer to ${request.prompt}`, 0.002);
    };

    const response = await post('/api/playground/sweep', sweepBody);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      base: { model: 'test-model', provider: 'custom' },
      variants: [
        { variant: { prompt: 'first', temperature: 0.1 }, status: 'fulfilled', value: expect.objectContaining({ content: 'answer to first' }) },
        { variant: { prompt: 'second', temperature: 0.9 }, status: 'rejected', error: 'The provider request failed.' },
      ],
    });
    expect(calls.map((call) => call.request)).toEqual(expect.arrayContaining([
      expect.objectContaining({ prompt: 'first', temperature: 0.1, baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY }),
      expect.objectContaining({ prompt: 'second', temperature: 0.9, baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY }),
    ]));
    const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-sweep' })).json<{ task: ModelTaskView }>().task;
    expect(latest.progress).toEqual({ modelCalls: 2, spentUsd: 0.002 });
  });

  it.each([
    ['a cost-cap refusal', new CostCapExceededError('the organization daily cap is spent'), 402, 'COST_CAP_EXCEEDED'],
    ['a provider rate limit', new ProviderError({ provider: 'custom', kind: 'rate_limited', message: 'slow down', statusCode: 429 }), 429, 'RATE_LIMITED'],
    ['any other provider failure', new Error('socket hang up'), 502, 'PROVIDER_ERROR'],
  ])('answers %s as before, and keeps the failure on the task', async (_name, error, status, code) => {
    script = async () => { throw error; };

    const response = await post('/api/playground/complete', completeBody);

    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code } });
    const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-complete' })).json<{ task: ModelTaskView }>().task;
    expect(latest).toMatchObject({ state: 'failed', failure: { status, code } });
  });

  it('answers 202 under Prefer: respond-async, shows the call, and is picked up as the caller\'s newest playground task', async () => {
    const jobId = await startHeld();

    expect(await view(jobId)).toMatchObject({ task: 'playground-complete', state: 'running', startedBy: 'starter', result: null });
    const latest = await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-complete,playground-sweep' });
    expect(latest.json<{ task: ModelTaskView }>().task.jobId).toBe(jobId);
    caller = testOrgContext(OTHER_ORG, 'admin', 'starter');
    expect((await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` })).statusCode).toBe(404);
    caller = testOrgContext(ORG, 'editor', 'starter');
    expect((await post(`/api/model-tasks/${jobId}/cancel`, undefined)).json()).toMatchObject({ state: 'cancelled' });
  });

  it('lets the starter or an admin cancel a run and its model call in flight, and no one else', async () => {
    const first = await startHeld();
    caller = testOrgContext(ORG, 'editor', 'someone-else');
    expect((await post(`/api/model-tasks/${first}/cancel`, undefined)).statusCode).toBe(403);
    expect(calls[0]?.request.signal?.aborted).toBe(false);

    caller = testOrgContext(ORG, 'editor', 'starter');
    expect((await post(`/api/model-tasks/${first}/cancel`, undefined)).json()).toMatchObject({ state: 'cancelled' });
    await expect.poll(() => calls[0]?.request.signal?.aborted).toBe(true);

    calls = [];
    const second = await startHeld();
    caller = testOrgContext(ORG, 'admin', 'an-admin');
    expect((await post(`/api/model-tasks/${second}/cancel`, undefined)).json()).toMatchObject({ state: 'cancelled' });
    await expect.poll(() => calls[0]?.request.signal?.aborted).toBe(true);
  });

  it('shows a playground run, prompt and answer, only to its starter or an admin', async () => {
    script = async (request) => answer(`private: ${request.prompt}`);
    const jobId = (await post('/api/playground/complete', completeBody, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;
    await waitFor(jobId, (task) => task.state === 'completed');

    caller = testOrgContext(ORG, 'editor', 'someone-else');
    const hidden = await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.body).not.toContain('private: hello');

    caller = testOrgContext(ORG, 'admin', 'an-admin');
    expect((await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` })).json()).toMatchObject({ result: { content: 'private: hello' } });
  });

  it('runs a completion a shutdown interrupted again after the restart, still reaching the caller\'s endpoint', async () => {
    const jobId = await startHeld();
    expect(storedTarget(jobId)).toHaveProperty('sealedApiKey');
    await playground.tasks.worker.stop();
    expect((await view(jobId)).state).toBe('queued');
    expect(storedTarget(jobId)).toHaveProperty('sealedApiKey');

    script = async (request) => answer(`after restart: ${request.prompt}`);
    const next = playground.tasks.startWorker();
    try {
      const ended = await waitFor(jobId, (task) => task.state === 'completed');
      expect(ended.result).toMatchObject({ content: 'after restart: hello' });
      expect(calls[1]?.request).toMatchObject({ baseUrl: CUSTOM_URL, apiKey: CUSTOM_KEY });
      expect(storedTarget(jobId)).toEqual(shownTarget);
    } finally {
      await next.stop();
    }
  });

  it('runs a sweep a shutdown interrupted again, rather than keep the variants the shutdown failed', async () => {
    script = heldCall;
    const started = await post('/api/playground/sweep', sweepBody, { prefer: 'respond-async' });
    const { jobId } = started.json<ModelTaskView>();
    await expect.poll(() => calls.length).toBe(2);
    await playground.tasks.worker.stop();
    expect((await view(jobId)).state).toBe('queued');

    script = async (request) => answer(`after restart: ${request.prompt}`);
    const next = playground.tasks.startWorker();
    try {
      const ended = await waitFor(jobId, (task) => task.state === 'completed');
      expect(ended.result).toMatchObject({ variants: [{ status: 'fulfilled' }, { status: 'fulfilled' }] });
    } finally {
      await next.stop();
    }
  });

  it('cancels a sweep part way without keeping a result', async () => {
    script = heldCall;
    const started = await post('/api/playground/sweep', sweepBody, { prefer: 'respond-async' });
    const { jobId } = started.json<ModelTaskView>();
    await expect.poll(() => calls.length).toBe(2);

    await post(`/api/model-tasks/${jobId}/cancel`, undefined);

    await expect.poll(() => calls.every((call) => call.request.signal?.aborted)).toBe(true);
    const ended = await waitFor(jobId, (task) => task.state === 'cancelled');
    expect(ended.result).toBeNull();
  });

  it.each([
    ['completed', async () => { await post('/api/playground/complete', completeBody); }],
    ['failed', async () => {
      script = async () => { throw new Error('socket hang up'); };
      await post('/api/playground/complete', completeBody);
    }],
    ['completed as a sweep', async () => { await post('/api/playground/sweep', sweepBody); }],
  ])('erases the caller\'s sealed key from a run that %s, keeping what shows the run', async (_state, run) => {
    await run();

    const [job] = playground.db.prepare('SELECT id, state FROM execution_jobs').all() as Array<{ id: string; state: string }>;
    expect(job?.state).toMatch(/^(completed|failed)$/);
    expect(storedTarget(job?.id ?? '')).toEqual(shownTarget);
  });

  it('keeps the sealed key while a run goes, and erases it once the run is cancelled', async () => {
    const jobId = await startHeld();
    expect(storedTarget(jobId)).toHaveProperty('sealedApiKey');

    await post(`/api/model-tasks/${jobId}/cancel`, undefined);

    expect(storedTarget(jobId)).toEqual(shownTarget);
  });

  it('erases the sealed key of a run cancelled before a worker picked it up', async () => {
    await playground.tasks.worker.stop();
    const jobId = (await post('/api/playground/complete', completeBody, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;
    expect(storedTarget(jobId)).toHaveProperty('sealedApiKey');

    expect((await post(`/api/model-tasks/${jobId}/cancel`, undefined)).json()).toMatchObject({ state: 'cancelled' });

    expect(storedTarget(jobId)).toEqual(shownTarget);
  });

  it('erases the sealed key of a run that ran out of time', async () => {
    await playground.tasks.worker.stop();
    const limited = playground.tasks.startWorker({ leaseMs: 300, maxExecutionMs: 300 });
    try {
      script = heldCall;
      const jobId = (await post('/api/playground/complete', completeBody, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;

      await waitFor(jobId, (task) => task.state === 'timed-out');

      expect(storedTarget(jobId)).toEqual(shownTarget);
    } finally {
      await limited.stop();
    }
  });

  it('answers 409 PLAYGROUND_KEY_UNAVAILABLE when the vault key that sealed the caller\'s key is gone, without calling the model', async () => {
    useRetirableSealingKey();
    const sealing = playground.vault.listKeyring().find((key) => key.active)?.fingerprint ?? '';
    // The KMS loses the sealing key as soon as the run is stored, before a worker unseals it.
    playground.db.exec(`CREATE TEMP TRIGGER lose_sealing_key AFTER INSERT ON execution_jobs BEGIN DELETE FROM vault_keyring WHERE fingerprint = '${sealing}'; END`);

    const response = await post('/api/playground/complete', completeBody);

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: { code: 'PLAYGROUND_KEY_UNAVAILABLE', message: 'The stored endpoint key can no longer be read; run again with the key.' } });
    expect(calls).toHaveLength(0);
    const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-complete' })).json<{ task: ModelTaskView }>().task;
    expect(latest).toMatchObject({ state: 'failed', failure: { status: 409, code: 'PLAYGROUND_KEY_UNAVAILABLE' }, progress: { modelCalls: 0 } });
  });

  it('fails a picked-up sweep whose sealed key can no longer be read as PLAYGROUND_KEY_UNAVAILABLE', async () => {
    useRetirableSealingKey();
    await playground.tasks.worker.stop();
    const jobId = (await post('/api/playground/sweep', sweepBody, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;
    retireSealingKey();
    const next = playground.tasks.startWorker();
    try {
      const ended = await waitFor(jobId, (task) => task.state === 'failed');

      expect(ended.failure).toMatchObject({ status: 409, code: 'PLAYGROUND_KEY_UNAVAILABLE' });
      expect(ended.progress.modelCalls).toBe(0);
      expect(calls).toHaveLength(0);
    } finally {
      await next.stop();
    }
  });

  describe('an endpoint URL that carries a query or fragment', () => {
    const QUERY_SECRET = 'sk-in-the-query';
    const ENDPOINT_PATH = `${CUSTOM_URL}/openai/deployments/d1/chat`;
    const QUERY_URL = `${ENDPOINT_PATH}?api-version=2024-10-21&api-key=${QUERY_SECRET}`;
    const FRAGMENT_URL = `${ENDPOINT_PATH}#key=${QUERY_SECRET}`;
    const storedRow = (jobId: string): string =>
      (playground.db.prepare('SELECT input_json FROM execution_jobs WHERE id = ?').get(jobId) as { input_json: string }).input_json;

    it.each([
      ['a completion with an Azure-style query', '/api/playground/complete', { ...completeBody, baseUrl: QUERY_URL }, QUERY_URL, 1],
      ['a sweep with a fragment', '/api/playground/sweep', { ...sweepBody, base: { ...sweepBody.base, baseUrl: FRAGMENT_URL } }, FRAGMENT_URL, 2],
    ])('seals %s whole with the key, keeps only its origin and path in plain text, and calls the full URL', async (_name, url, body, fullUrl, callCount) => {
      await playground.tasks.worker.stop();
      const jobId = (await post(url, body, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;

      const waiting = storedRow(jobId);
      expect(waiting).not.toContain(QUERY_SECRET);
      expect(waiting).not.toContain('api-version');
      expect(storedTarget(jobId)).toMatchObject({ baseUrl: ENDPOINT_PATH, sealedBaseUrl: expect.any(String), sealedApiKey: expect.any(String) });
      expect(playground.vault.unseal(storedTarget(jobId)['sealedBaseUrl'] as string)).toBe(fullUrl);

      const next = playground.tasks.startWorker();
      try {
        await waitFor(jobId, (task) => task.state === 'completed');
      } finally {
        await next.stop();
      }

      expect(calls).toHaveLength(callCount);
      expect(calls.every((call) => call.request.baseUrl === fullUrl && call.request.apiKey === CUSTOM_KEY)).toBe(true);
      expect(storedTarget(jobId)).toEqual({ model: 'test-model', provider: 'custom', baseUrl: ENDPOINT_PATH });
      expect(storedRow(jobId)).not.toContain(QUERY_SECRET);
    });

    it('keeps a URL with no query or fragment as given, sealing nothing but the key', async () => {
      await playground.tasks.worker.stop();
      const jobId = (await post('/api/playground/complete', { ...completeBody, baseUrl: ENDPOINT_PATH }, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;

      expect(storedTarget(jobId)).toEqual({ model: 'test-model', provider: 'custom', baseUrl: ENDPOINT_PATH, sealedApiKey: expect.any(String) });
    });

    it('fails a run whose sealed URL can no longer be read as PLAYGROUND_KEY_UNAVAILABLE, without calling the model', async () => {
      useRetirableSealingKey();
      await playground.tasks.worker.stop();
      // A caller URL always comes with a caller key, sealed by the same vault
      // key; the URL is read back first, so its failure is the one that ends the run.
      const jobId = (await post('/api/playground/complete', { ...completeBody, baseUrl: QUERY_URL }, { prefer: 'respond-async' })).json<ModelTaskView>().jobId;
      expect(storedTarget(jobId)).toHaveProperty('sealedBaseUrl');
      retireSealingKey();
      const next = playground.tasks.startWorker();
      try {
        const ended = await waitFor(jobId, (task) => task.state === 'failed');
        expect(ended.failure).toMatchObject({ status: 409, code: 'PLAYGROUND_KEY_UNAVAILABLE' });
        expect(calls).toHaveLength(0);
      } finally {
        await next.stop();
      }
    });
  });

  it.each([
    ['/api/playground/complete', { prompt: 'p', model: 'm', provider: 'custom', baseUrl: 'http://169.254.169.254/latest', apiKey: 'k' }],
    ['/api/playground/sweep', { base: { prompt: 'p', model: 'm', provider: 'custom', baseUrl: 'http://127.0.0.1:2375', apiKey: 'k' }, variants: [{ prompt: 'v' }] }],
  ])('refuses a caller-supplied base URL at a private address on %s', async (url, payload) => {
    const guarded = Fastify();
    guarded.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(ORG); });
    const strict = registerTestPlayground(guarded, { complete: async () => { throw new Error('must not be called'); } }, {});
    try {
      const response = await guarded.inject({ method: 'POST', url, payload });

      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'OUTBOUND_URL_BLOCKED' } });
      expect(strict.db.prepare('SELECT COUNT(*) AS n FROM execution_jobs').get()).toEqual({ n: 0 });
    } finally {
      await guarded.close();
      await strict.stop();
    }
  });

  it.each([
    ['/api/playground/complete', { prompt: 'p', model: 'promptsheon-simulator', provider: 'simulated' }],
    ['/api/playground/sweep', { base: { prompt: 'p', model: 'promptsheon-simulator', provider: 'simulated' }, variants: [{ prompt: 'v' }] }],
  ])('refuses the retired simulated provider on %s', async (url, payload) => {
    const response = await post(url, payload);

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: expect.any(String) } });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['/api/playground/complete', 'anthropic', { ...completeBody, provider: 'anthropic', apiKey: undefined }],
    ['/api/playground/complete', 'custom', { ...completeBody, apiKey: undefined }],
    ['/api/playground/sweep', 'openai', { ...sweepBody, base: { ...sweepBody.base, provider: 'openai', apiKey: undefined } }],
  ])('refuses a caller base URL with no caller key on %s (%s) with 422 before queuing a task', async (url, _provider, payload) => {
    const response = await post(url, payload);

    expect(response.statusCode).toBe(422);
    const issues = response.json<{ error: { code: string; issues: Array<{ message: string }> } }>().error;
    expect(issues.code).toBe('VALIDATION_ERROR');
    expect(issues.issues.map((issue) => issue.message)).toEqual([expect.stringMatching(/caller-supplied baseUrl needs a caller-supplied apiKey/)]);
    expect(calls).toHaveLength(0);
    expect(playground.db.prepare('SELECT COUNT(*) AS n FROM execution_jobs').get()).toEqual({ n: 0 });
  });
});

describe('a playground task through the gateway\'s spend gate', () => {
  it('books the call to the caller\'s organization under the playground capability, and shows it on the task', async () => {
    const ledgerDb = buildTestDb();
    const caps = { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(ledgerDb) };
    const router: Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'> = {
      async completeWithEstimateFlag(request): Promise<FlaggedCompletion> {
        return { content: 'answer', promptTokens: 10, completionTokens: 5, costUsd: 0.003, model: request.model, stopReason: 'end_turn', usageEstimated: false };
      },
      // eslint-disable-next-line require-yield
      async *stream() { throw new Error('the playground does not stream'); },
    };
    const gateway = new Gateway({ cache: new ResponseCache(), fallback: new FallbackChain(['anthropic']), rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }), router, spend: new SpendGate(caps) });
    const app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(ORG, 'editor', 'starter'); });
    const playground = registerTestPlayground(app, gateway);
    try {
      const response = await app.inject({ method: 'POST', url: '/api/playground/complete', payload: { prompt: 'p', model: 'claude-haiku-5-5', provider: 'anthropic' } });

      expect(response.statusCode).toBe(200);
      expect(caps.ledger.todayUsed(ORG, 'playground')).toBeCloseTo(0.003, 9);
      const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=playground-complete' })).json<{ task: ModelTaskView }>().task;
      expect(latest.progress.spentUsd).toBeCloseTo(0.003, 9);
    } finally {
      await app.close();
      await playground.stop();
      ledgerDb.close();
    }
  });
});

describe('vault sealing', () => {
  it('reads back what it sealed, and refuses a value that was altered or never sealed', () => {
    const db = buildTestDb();
    try {
      const vault = new VaultRepo(db, new LocalKms(db));
      const sealed = vault.seal('secret');

      expect(sealed).not.toContain('secret');
      expect(vault.unseal(sealed)).toBe('secret');
      const tampered = `${sealed.slice(0, -4)}${sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
      expect(() => vault.unseal(tampered)).toThrow();
      expect(() => vault.unseal('not-sealed')).toThrow();
    } finally {
      db.close();
    }
  });

  it('rotates to a fresh key, and still reads back what the retired key sealed', () => {
    const db = buildTestDb();
    try {
      const vault = new VaultRepo(db, new LocalKms(db));
      const retiring = vault.listKeyring().find((key) => key.active);
      const sealed = vault.seal('secret');

      const next = vault.rotate(retiring?.fingerprint ?? '', 'next');

      expect(next).toMatchObject({ label: 'next', active: true });
      expect(vault.listKeyring().filter((key) => key.active).map((key) => key.fingerprint)).toEqual([next.fingerprint]);
      expect(vault.unseal(sealed)).toBe('secret');
      expect(vault.unseal(vault.seal('fresh'))).toBe('fresh');
    } finally {
      db.close();
    }
  });
});

describe('playground sweep task', () => {
  it('fails a sweep whose sealed key cannot be read without calling the model or counting model calls', async () => {
    const calls: GatewayRequest[] = [];
    const task = playgroundSweepTask({
      gateway: { complete: async (request) => { calls.push(request); return answer('never'); } },
      sealer: { seal: (value) => value, unseal: () => { throw new Error('the value was not sealed by the vault'); } },
    });
    const spent: number[] = [];
    const input = {
      actorId: 'user-1',
      target: { model: 'test-model', provider: 'custom', baseUrl: CUSTOM_URL, sealedApiKey: 'unreadable' },
      variants: [{ prompt: 'a', temperature: 0 }, { prompt: 'b', temperature: 1 }],
    };

    await expect(task.run(ORG, input, { signal: new AbortController().signal, onSpent: (cost) => spent.push(cost) })).rejects.toBeInstanceOf(PlaygroundKeyUnavailableError);
    expect(calls).toHaveLength(0);
    expect(spent).toHaveLength(0);
  });
});
