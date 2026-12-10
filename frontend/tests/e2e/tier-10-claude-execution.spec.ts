import { test, expect, request } from '@playwright/test';
import { bootstrapAdminViaApi } from './helpers/seed-session';
import { connectReplayedClaude, REPLAYED_CLAUDE_MODEL } from './helpers/claude';

const BACKEND_PORT = process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081';
const BACKEND_URL = `http://127.0.0.1:${BACKEND_PORT}`;

// Everything that reaches the model is fixed, so the request matches its
// recorded Claude exchange byte for byte on every run.
const MANIFEST_ID = 'e2e-claude-execution';
const SYSTEM_PROMPT = 'Answer with the single word that names the city. No punctuation.';
const QUESTION = 'What is the capital of France?';
const MODEL = { provider: 'anthropic', modelId: REPLAYED_CLAUDE_MODEL, temperature: 0, maxTokens: 16 };

function agentManifest(id: string): Record<string, unknown> {
  const nodeManifest = {
    id: `${id}-node-manifest`,
    version: 1,
    prompt: { systemPrompt: SYSTEM_PROMPT, userTemplate: '{{input}}' },
    model: MODEL,
    runtime: { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '',
    updatedAt: '',
  };
  return {
    id,
    version: 1,
    prompt: { systemPrompt: SYSTEM_PROMPT, userTemplate: '{{input}}' },
    model: MODEL,
    runtime: { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [{
      id: 'respond',
      name: 'Respond',
      description: 'Answers the question',
      goal: 'Respond to the input',
      manifest: nodeManifest,
      dependsOn: [],
      preGuardrails: [],
      postGuardrails: [],
      observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
      hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false },
      retry: { kind: 'constant', maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1_000 },
      conversationManager: { kind: 'sliding-window', windowSize: 4 },
      state: { enabled: false, type: 'stateless' },
      limits: { outputTokens: 16 },
    }],
    edges: [],
    metadata: { capabilityId: 'unknown' },
    createdAt: '',
    updatedAt: '',
  };
}

test('tier 10: executes a Claude manifest and exposes trace evidence', async () => {
  const ctx = await request.newContext({ baseURL: BACKEND_URL });
  const session = await bootstrapAdminViaApi(BACKEND_URL, {
    orgName: `Claude Execution Org ${Date.now()}`,
    adminEmail: `claude-execution-${Date.now()}@promptsheon.test`,
  });
  await connectReplayedClaude(ctx, BACKEND_URL, session.apiKey);
  const headers = { Authorization: `Bearer ${session.apiKey}` };

  const manifestResponse = await ctx.post('/api/manifests', {
    headers,
    data: agentManifest(MANIFEST_ID),
  });
  expect(manifestResponse.ok(), await manifestResponse.text()).toBeTruthy();
  const { hash } = (await manifestResponse.json()) as { hash: string };

  const executionResponse = await ctx.post('/api/executions', {
    headers,
    data: { manifestHash: hash, inputs: { input: QUESTION }, preview: true },
  });
  expect(executionResponse.ok(), await executionResponse.text()).toBeTruthy();
  const execution = (await executionResponse.json()) as {
    status: string;
    nodeResults: Record<string, { output: string }>;
  };
  expect(execution.status, JSON.stringify(execution)).toBe('completed');
  expect(execution.nodeResults['respond']?.output).toMatch(/paris/i);

  const tracesResponse = await ctx.get('/api/traces', { headers, params: { page: 1, pageSize: 25, nameLike: `manifest:${hash.slice(0, 12)}` } });
  expect(tracesResponse.ok(), await tracesResponse.text()).toBeTruthy();
  const traces = (await tracesResponse.json()) as { items: Array<{ id: string; status: string }> };
  expect(traces.items).toHaveLength(1);
  expect(traces.items[0]?.status).toBe('success');

  const evidenceResponse = await ctx.get(`/api/traces/${traces.items[0]?.id}/evidence`, { headers });
  expect(evidenceResponse.ok(), await evidenceResponse.text()).toBeTruthy();
  const evidence = (await evidenceResponse.json()) as { items: Array<{ eventType: string }> };
  expect(evidence.items.length).toBeGreaterThan(0);
  await ctx.dispose();
});
