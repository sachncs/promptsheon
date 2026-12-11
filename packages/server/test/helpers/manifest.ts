import type { ManifestRepo } from '../../src/repos/manifest.js';
import type { Manifest, SubCapabilityManifest } from '@promptsheon/shared';

/** Model policy used by default: Claude Haiku, answered from recorded exchanges in tests. */
const CLAUDE_MODEL: Manifest['model'] = {
  provider: 'anthropic',
  modelId: 'claude-haiku-5-5',
  temperature: 0,
  maxTokens: 100,
};

/**
 * Recording calls the live API, which answers far slower than a replay; the
 * timeouts are not part of the recorded request, so they widen only then.
 */
const RECORDING = process.env['PROMPTSHEON_CLAUDE_RECORD'] === '1';

/** Leaf manifest (no nodes) on Claude Haiku; `overrides` replace top-level fields. */
export function buildLeafManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    id: 'm1',
    version: 1,
    prompt: { systemPrompt: 'x', userTemplate: '{{input}}' },
    model: { ...CLAUDE_MODEL },
    runtime: {
      timeoutMs: 1000,
      nodeTimeoutMs: RECORDING ? 60_000 : 1000,
      totalTimeoutMs: RECORDING ? 180_000 : 5000,
      maxRetries: 0,
      canaryPercent: 0,
      concurrencyLimit: 1,
    },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
    nodes: [],
    edges: [],
    metadata: { capabilityId: 'cap1' },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/** DAG node wrapping a leaf manifest; `overrides` replace node fields. */
export function buildSubCapability(id: string, overrides: Partial<SubCapabilityManifest> = {}): SubCapabilityManifest {
  return {
    id,
    name: id,
    description: '',
    goal: `goal of ${id}`,
    manifest: buildLeafManifest({ id: `${id}-manifest` }),
    dependsOn: [],
    preGuardrails: [],
    postGuardrails: [],
    observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
    hooks: {},
    retry: { kind: 'constant', maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1000 },
    conversationManager: { kind: 'sliding-window' },
    state: { enabled: false, type: 'stateless' },
    limits: {},
    ...overrides,
  };
}

/** Manifest with the given DAG nodes and edges on Claude Haiku. */
export function buildManifest(nodes: SubCapabilityManifest[], edges: Manifest['edges'] = [], overrides: Partial<Manifest> = {}): Manifest {
  return buildLeafManifest({ nodes, edges, ...overrides });
}

/**
 * Stores `manifest` for `organizationId` through the repository and returns
 * its hash, failing the test when the repository refuses it.
 */
export function storeManifest(
  repo: Pick<ManifestRepo, 'create'>,
  manifest: Manifest,
  organizationId: string,
  opts: { goal?: string; createdBy?: string } = {},
): string {
  const hash = repo.create(manifest, organizationId, { createdBy: opts.createdBy ?? 'tester', ...(opts.goal === undefined ? {} : { goal: opts.goal }) });
  if (hash === null) throw new Error(`manifest refused for organization ${organizationId}`);
  return hash;
}
