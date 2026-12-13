import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession, type SessionInfo } from './helpers/seed-session';
import { connectReplayedClaude, REPLAYED_CLAUDE_MODEL } from './helpers/claude';
import { startOpenAiWire, type OpenAiWire } from './helpers/openai-wire';

/**
 * The OpenAI-compatible surface without a live model: the provider settings,
 * the gateway's `/v1` endpoints answered by replayed Claude, and the
 * playground's custom endpoint pointed at a local endpoint that serves an
 * OpenAI wire-format protocol fixture. No request leaves the machine.
 */

const BACKEND_URL = `http://127.0.0.1:${process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081'}`;
/** Matches the recorded exchange: this prompt with a 1024-token budget. */
const READY = { model: REPLAYED_CLAUDE_MODEL, max_tokens: 1024, messages: [{ role: 'user', content: 'Reply with the single word: ready' }] };
const FIXTURE_TEXT = 'Protocol fixture: not model output.';
const FIXTURE_KEY = 'sk-e2e-fixture-endpoint';

let admin: SessionInfo;
let backend: APIRequestContext;
let wire: OpenAiWire;

function auth(): Record<string, string> {
  return { Authorization: `Bearer ${admin.apiKey}` };
}

/** Sets the install-wide provider through the settings API. */
async function setProvider(provider: string): Promise<void> {
  const response = await backend.put('/api/settings/llm.provider', { headers: auth(), data: { value: provider } });
  expect(response.ok(), await response.text()).toBeTruthy();
}

test.describe('tier 22: OpenAI-compatible gateway and provider settings', () => {
  test.beforeAll(async ({ baseURL }) => {
    if (!baseURL) throw new Error('baseURL not provided');
    admin = await bootstrapAdminViaApi(baseURL, {
      orgName: `Tier 22 Org ${Date.now()}`,
      adminName: 'Tier 22 Admin',
      adminEmail: `tier-22-${Date.now()}@promptsheon.test`,
    });
    backend = await request.newContext({ baseURL: BACKEND_URL });
    await connectReplayedClaude(backend, BACKEND_URL, admin.apiKey);
    wire = await startOpenAiWire();
  });

  test.afterAll(async () => {
    // Later tiers run on Claude: leave the provider as the suite configured it.
    await setProvider('anthropic');
    await backend.dispose();
    await wire.close();
  });

  test('answers chat completions in the OpenAI format, buffered and streamed, from replayed Claude', async () => {
    const models = await backend.get('/v1/models', { headers: auth() });
    expect(models.ok()).toBeTruthy();
    expect(await models.json()).toMatchObject({ object: 'list', data: [{ id: REPLAYED_CLAUDE_MODEL, object: 'model' }] });

    const buffered = await backend.post('/v1/chat/completions', { headers: auth(), data: READY });
    expect(buffered.ok(), await buffered.text()).toBeTruthy();
    expect(await buffered.json()).toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 },
    });

    const streamed = await backend.post('/v1/chat/completions', { headers: auth(), data: { ...READY, stream: true, stream_options: { include_usage: true } } });
    expect(streamed.ok()).toBeTruthy();
    expect(streamed.headers()['content-type']).toContain('text/event-stream');
    const events = (await streamed.text()).split('\n\n').filter(Boolean);
    expect(events.at(-1)).toBe('data: [DONE]');
    expect(events.join('\n')).toContain('"content":"ready"');
    expect(events.join('\n')).toContain('"finish_reason":"stop"');
  });

  test('refuses an unauthenticated call and an unsupported parameter with OpenAI-style errors', async () => {
    const anonymous = await backend.post('/v1/chat/completions', { data: READY });
    expect(anonymous.status()).toBe(401);

    const unsupported = await backend.post('/v1/chat/completions', { headers: auth(), data: { ...READY, top_p: 0.5 } });
    expect(unsupported.status()).toBe(422);
    expect(await unsupported.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', type: 'invalid_request_error', param: 'top_p' } });
  });

  test('a provider chosen in settings applies to the next gateway call without a restart', async ({ page }) => {
    await clearClientState(page);
    await seedSession(page, admin);
    // Fill only once the stored settings have loaded: their arrival re-renders the fields, and a
    // fill that lands at the same moment can be merged with the loaded value (seen in Firefox).
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings' && response.request().method() === 'GET');
    await page.goto('/app/settings');
    await loaded;

    const provider = page.getByLabel('LLM provider', { exact: true });
    await provider.fill('openai');
    await expect(provider).toHaveValue('openai');
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/settings/llm.provider') && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save LLM provider' }).click();
    const savedResponse = await saved;
    expect(savedResponse.status(), `${savedResponse.request().postData()} -> ${await savedResponse.text()}`).toBe(200);

    // No OpenAI key is configured, so the call is refused before any request is sent.
    const refused = await backend.post('/v1/chat/completions', { headers: auth(), data: READY });
    expect(refused.status()).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'OpenAI API key missing' } });

    await provider.fill('anthropic');
    await page.getByRole('button', { name: 'Save LLM provider' }).click();
    await expect.poll(async () => (await backend.post('/v1/chat/completions', { headers: auth(), data: READY })).status()).toBe(200);
  });

  test('settings refuse a provider base URL that is not a URL', async ({ page }) => {
    await clearClientState(page);
    await seedSession(page, admin);
    // Fill only once the stored settings have loaded: their arrival re-renders the fields, and a
    // fill that lands at the same moment can be merged with the loaded value (seen in Firefox).
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings' && response.request().method() === 'GET');
    await page.goto('/app/settings');
    await loaded;

    await page.getByLabel('Custom provider base URL', { exact: true }).fill('not a url');
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/settings/llm.customBaseUrl') && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save Custom provider base URL' }).click();
    expect((await saved).status()).toBe(422);
    await expect(page.getByText(/validation failed/i)).toBeVisible();
  });

  test('the playground calls an OpenAI-compatible custom endpoint with the key entered', async ({ page }) => {
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/playground');

    await page.locator('textarea').first().fill('Tier 22 custom endpoint prompt');
    await page.getByLabel('Provider').click();
    await page.getByRole('option', { name: 'Custom endpoint' }).click();
    await page.getByLabel('Model').fill(REPLAYED_CLAUDE_MODEL);
    await page.getByLabel('Base URL').fill(`${wire.url}/v1`);
    await page.getByLabel('API key').fill(FIXTURE_KEY);
    await page.getByRole('button', { name: /^run$/i }).click();

    await expect(page.locator('pre').filter({ hasText: FIXTURE_TEXT })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`custom/${REPLAYED_CLAUDE_MODEL}`)).toBeVisible();
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]?.path).toBe('/v1/chat/completions');
    expect(wire.requests[0]?.headers['authorization']).toBe(`Bearer ${FIXTURE_KEY}`);
    expect(wire.requests[0]?.body).toEqual({ model: REPLAYED_CLAUDE_MODEL, messages: [{ role: 'user', content: 'Tier 22 custom endpoint prompt' }] });
  });

  test('the playground reports an OpenAI provider with no key instead of calling it', async ({ page }) => {
    const before = wire.requests.length;
    await clearClientState(page);
    await seedSession(page, admin);
    await page.goto('/app/playground');

    await page.locator('textarea').first().fill('Tier 22 unconfigured OpenAI prompt');
    await page.getByLabel('Provider').click();
    await page.getByRole('option', { name: 'OpenAI' }).click();
    await page.getByRole('button', { name: /^run$/i }).click();

    await expect(page.getByRole('alert').filter({ hasText: /provider request failed/i })).toBeVisible({ timeout: 15_000 });
    expect(wire.requests).toHaveLength(before);
  });
});
