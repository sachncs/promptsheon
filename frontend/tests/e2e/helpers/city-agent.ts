import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { REPLAYED_CLAUDE_MODEL } from './claude';

/**
 * The one-node agent whose single Claude exchange is recorded: it names the
 * capital of France. Everything that reaches the model is fixed, so every run
 * of it, in any spec, replays the same recording.
 */

/** The agent's system prompt. */
export const CITY_SYSTEM_PROMPT = 'Answer with the single word that names the city. No punctuation.';
/** The question each run asks. */
export const CITY_QUESTION = 'What is the capital of France?';
/** The manifest id the recording was made with. */
export const CITY_MANIFEST_ID = 'e2e-claude-execution';

const MODEL = { provider: 'anthropic', modelId: REPLAYED_CLAUDE_MODEL, temperature: 0, maxTokens: 16 };
const RUNTIME = { timeoutMs: 5_000, nodeTimeoutMs: 2_000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 };
const COMMON = {
  version: 1,
  prompt: { systemPrompt: CITY_SYSTEM_PROMPT, userTemplate: '{{input}}' },
  model: MODEL,
  runtime: RUNTIME,
  context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
  memory: { enabled: false, type: 'stateless' },
  guardrails: { pre: [], post: [] },
  tools: [],
  mcpServers: [],
  evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
  edges: [],
  createdAt: '',
  updatedAt: '',
};

/** The agent's manifest: one node, `respond`, that names a city. */
export function cityAgent(id: string = CITY_MANIFEST_ID): Record<string, unknown> {
  return {
    ...COMMON,
    id,
    nodes: [{
      id: 'respond',
      name: 'Respond',
      description: 'Answers the question',
      goal: 'Respond to the input',
      manifest: { ...COMMON, id: `${id}-node-manifest`, nodes: [], metadata: {} },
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
    metadata: { capabilityId: 'unknown' },
  };
}

/** What {@link seedCityCapability} created. */
export interface SeededCityCapability {
  capabilityId: string;
  versionId: string;
  manifestHash: string;
  manifest: string;
  executionId: string;
}

async function postJson<T>(api: APIRequestContext, headers: Record<string, string>, path: string, data: unknown): Promise<T> {
  const response = await api.post(path, { headers, data });
  expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/**
 * Creates a capability named `name` in `projectId` with the city agent as its
 * version 1, and runs that version once on replayed Claude, all through the
 * API. The organization must already be connected to replayed Claude.
 *
 * Every spec signs in to the one organization the installation has, and a run
 * is filed under the newest capability version with its manifest's hash, so
 * each call gives the manifest its own id: the run is then this capability's.
 * The id never reaches the model, so the recorded exchange still replays.
 */
export async function seedCityCapability(
  api: APIRequestContext,
  headers: Record<string, string>,
  projectId: string,
  name: string,
): Promise<SeededCityCapability> {
  const capability = await postJson<{ id: string }>(api, headers, '/api/capabilities', { projectId, name, description: '' });
  const agent = cityAgent(`${CITY_MANIFEST_ID}-${randomUUID()}`);
  const { hash } = await postJson<{ hash: string }>(api, headers, '/api/manifests', agent);
  const manifest = JSON.stringify(agent);
  const version = await postJson<{ id: string }>(api, headers, '/api/capability-versions', { capabilityId: capability.id, version: 1, manifest, manifestHash: hash });
  await postJson(api, headers, '/api/executions', { manifestHash: hash, inputs: { input: CITY_QUESTION }, preview: true });
  const executions = await api.get('/api/executions', { headers, params: { capabilityVersionId: version.id } });
  expect(executions.ok(), await executions.text()).toBeTruthy();
  const executionId = ((await executions.json()) as { items: Array<{ id: string }> }).items[0]?.id;
  if (!executionId) throw new Error('the run left no execution record');
  return { capabilityId: capability.id, versionId: version.id, manifestHash: hash, manifest, executionId };
}
