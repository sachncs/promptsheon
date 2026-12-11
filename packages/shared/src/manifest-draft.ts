import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, DEFAULT_NODE_TIMEOUT_MS } from './types/config.js';
import type { Manifest, SubCapabilityManifest, ToolSpec } from './types/manifest.js';
import { BUILTIN_TOOL_SPECS } from './builtin-tools.js';
import type { IntentPlan } from './intent-plan.js';
import type { IntentSpec } from './intent-spec.js';

/** Scorer that judges an output against the intent its agent was built from. */
export const INTENT_FIDELITY_SCORER = 'intent-fidelity';

/**
 * A manifest with every setting at its default and no nodes: what the editor
 * starts from and what generated manifests are built on.
 */
export function blankManifest(now: string): Manifest {
  return {
    id: '',
    version: 1,
    prompt: { systemPrompt: 'You are a helpful assistant.', userTemplate: '{{input}}' },
    model: { provider: DEFAULT_LLM_PROVIDER, modelId: DEFAULT_LLM_MODEL, temperature: 0.7, maxTokens: 4096 },
    runtime: { timeoutMs: 30000, nodeTimeoutMs: DEFAULT_NODE_TIMEOUT_MS, totalTimeoutMs: 300000, maxRetries: 3, canaryPercent: 0, concurrencyLimit: 10 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: { capabilityId: '' },
    createdAt: now,
    updatedAt: now,
  };
}

/** A single-agent node with default settings, whose own manifest carries its prompt. */
export function leafManifest(node: { id: string; name: string; goal: string; description?: string; systemPrompt?: string }, now: string): SubCapabilityManifest {
  const base = blankManifest(now);
  return {
    id: node.id,
    name: node.name,
    description: node.description ?? '',
    goal: node.goal,
    manifest: {
      ...base,
      id: `${node.id}-leaf`,
      prompt: node.systemPrompt === undefined ? base.prompt : { ...base.prompt, systemPrompt: node.systemPrompt },
    },
    dependsOn: [],
    preGuardrails: [],
    postGuardrails: [],
    observability: { logInputs: true, logOutputs: true, trackLatency: true, trackCost: true },
    hooks: { beforeInvocation: false, afterInvocation: false, beforeModelCall: false, afterModelCall: false, beforeToolCall: false, afterToolCall: false },
    retry: { kind: 'exponential', maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10000 },
    conversationManager: { kind: 'sliding-window', windowSize: 20 },
    state: { enabled: false, type: 'stateless' },
    limits: {},
  };
}

/** Where a manifest built from an intent plan belongs and what it is evaluated on. */
export interface IntentManifestTarget {
  capabilityId: string;
  /** The manifest id, unique within the capability. */
  id: string;
  /** The dataset of the plan's dev cases; the sealed cases are never listed, so builders cannot read them. */
  devDatasetId: string | null;
  now: string;
}

/**
 * The catalog tools the plan asks to execute. Each is declared on every
 * agent, which may call it only once a person grants the request and until
 * that grant expires.
 */
export function requestedTools(plan: Pick<IntentPlan, 'grantRequests'>): ToolSpec[] {
  const names = new Set(plan.grantRequests.filter((grant) => grant.access === 'execute').map((grant) => grant.resource));
  return [...names].flatMap((name) => {
    const spec = BUILTIN_TOOL_SPECS[name];
    return spec ? [spec] : [];
  });
}

/**
 * The manifest that builds an intent plan: one node per planned agent with
 * its prompt and the catalog tools the plan asks to execute, the plan's data flow, the intent's goal and criteria, and the
 * intent version it came from in its metadata, which makes that link part of
 * the manifest's content hash.
 */
export function manifestFromIntentPlan(plan: IntentPlan, spec: IntentSpec, target: IntentManifestTarget): Manifest {
  const base = blankManifest(target.now);
  const tools = requestedTools(plan);
  return {
    ...base,
    id: target.id,
    nodes: plan.nodes.map((node) => {
      const leaf = leafManifest({ id: node.id, name: node.name, goal: node.goal, description: node.description, systemPrompt: node.suggestedPrompt }, target.now);
      return { ...leaf, manifest: { ...leaf.manifest, tools } };
    }),
    edges: plan.edges,
    // Judged on whether it does what the intent asked, not merely on how its output reads.
    evaluation: {
      ...base.evaluation,
      datasets: target.devDatasetId === null ? [] : [target.devDatasetId],
      scorers: [INTENT_FIDELITY_SCORER],
      primaryScorer: INTENT_FIDELITY_SCORER,
    },
    metadata: {
      capabilityId: target.capabilityId,
      goal: spec.goal,
      acceptanceCriteria: spec.criteria.map((criterion) => `Given ${criterion.given}, when ${criterion.when}, then ${criterion.then}.`),
      nonGoals: spec.nonGoals,
      intent: { id: plan.intentId, seq: plan.intentSeq, hash: plan.intentHash },
    },
  };
}
