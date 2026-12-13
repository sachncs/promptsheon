import type { CheckpointState } from '../../src/application/execution-ports.js';
import type { AppConfig, Manifest, SubCapabilityManifest, SseEvent } from '@promptsheon/shared';
import type { Model, BaseModelConfig } from '@strands-agents/sdk';
import { ManifestGraphExecutor, type ExecuteOptions, type ExecutionTrace } from '../../src/agents/executor/executor.js';
import { SseHub } from '../../src/sse/hub.js';
import { NO_REACH, ToolRegistry, type ModelAdapter, type ToolAdapter, type ToolAuthorizer, type ToolPolicy } from '../../src/application/execution-ports.js';
import { CedarAuthorizer } from '../../src/policy/authorizer.js';
import { CedarToolPolicy } from '../../src/policy/tool-authorizer.js';
import { RouterModelAdapter } from '../../src/application/provider-adapters.js';
import { LlmRouter } from '../../src/llm/router.js';
import type { ClaudeReplay } from '../../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel } from './claude.js';
import { buildTestConfig } from './config.js';
import { buildSubCapability } from './manifest.js';

type Deps = ConstructorParameters<typeof ManifestGraphExecutor>[0];

/** In-memory checkpoint port recording every save, usable as `ExecuteOptions.checkpoints`. */
export class MemoryCheckpoints {
  readonly saved: Array<Parameters<NonNullable<ExecuteOptions['checkpoints']>['save']>[0]> = [];
  failSaveAfter = Number.POSITIVE_INFINITY;

  list(executionId: string): Array<{ stepId: string; state: CheckpointState; output: string; metadata: Record<string, unknown> }> {
    const latest = new Map<string, (typeof this.saved)[number]>();
    for (const entry of this.saved) if (entry.executionId === executionId) latest.set(entry.stepId, entry);
    return [...latest.values()].map((entry) => ({ stepId: entry.stepId, state: entry.state, output: entry.output, metadata: entry.metadata }));
  }

  save(input: (typeof this.saved)[number]): void {
    if (this.saved.length >= this.failSaveAfter) throw new Error('simulated crash while saving checkpoint');
    this.saved.push(input);
  }
}

/** Organization whose events the harness captures; runs must pass it as `organizationId` to be observed. */
export const HARNESS_ORG = 'org-1';

/** Builds an executor on a fresh hub and captures every SSE event its {@link HARNESS_ORG} runs emit. */
export function buildExecutorHarness(deps: Partial<Deps> = {}): {
  executor: ManifestGraphExecutor;
  events: SseEvent[];
  kinds(): string[];
  hub: SseHub;
} {
  const hub = new SseHub();
  const events: SseEvent[] = [];
  hub.subscribe(HARNESS_ORG, { id: 'c', send: (event: SseEvent) => { events.push(event); }, close: () => undefined });
  const executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub, toolPolicy: productionToolPolicy(), ...deps });
  return {
    executor,
    events,
    hub,
    kinds: () => events.map((event) => String((event.data as { kind?: string }).kind ?? event.type)),
  };
}

let toolPolicy: CedarToolPolicy | undefined;

/** The tool policy production runs use: the repository's Cedar policy file. Harness executors get it by default. */
export function productionToolPolicy(): CedarToolPolicy {
  if (!toolPolicy) {
    const authorizer = new CedarAuthorizer({});
    authorizer.load();
    toolPolicy = new CedarToolPolicy(authorizer);
  }
  return toolPolicy;
}

/** Registry holding the given tools plus a authorizer that allows all of them for any org. */
export function buildToolRegistry(tools: ToolAdapter[]): { registry: ToolRegistry; authorizer: ToolAuthorizer } {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return { registry, authorizer: { authorize: () => true } };
}

/**
 * Tool adapter that records calls and returns `result(input)`. `inputSchema`
 * is what the model is shown; name the arguments a test expects the model to pass.
 */
export function buildTool(
  name: string,
  result: (input: Record<string, unknown>) => unknown = () => 'ok',
  inputSchema: Record<string, unknown> = { type: 'object', properties: {} },
): ToolAdapter & { calls: Array<{ input: Record<string, unknown>; organizationId: string; idempotencyKey: string | undefined }> } {
  const calls: Array<{ input: Record<string, unknown>; organizationId: string; idempotencyKey: string | undefined }> = [];
  return {
    name,
    description: `tool ${name}`,
    inputSchema,
    reach: NO_REACH,
    calls,
    invoke: async (input, context) => {
      calls.push({ input, organizationId: context.organizationId, idempotencyKey: context.idempotencyKey });
      return result(input);
    },
  };
}

/** Declares `name` as a tool on a node manifest. */
export function withTool(node: SubCapabilityManifest, name: string): SubCapabilityManifest {
  return { ...node, manifest: { ...node.manifest, tools: [...node.manifest.tools, { name, description: name, inputSchema: { type: 'object' }, config: {} }] } };
}

export type { ExecuteOptions, ExecutionTrace, Manifest, Model, BaseModelConfig };

/** Output budget of a {@link claudeNode} unless the test sets another. */
export const CLAUDE_NODE_MAX_TOKENS = 1024;

/** API key the replay endpoint receives; it accepts any key and never forwards this one. */
const REPLAY_API_KEY = 'replayed';

/** Router retries are off so a test sees each injected transport fault exactly once. */
const NO_RETRY = { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } as const;

/**
 * DAG node answered by Claude (`claude-haiku-5-5` on the Anthropic provider)
 * with `systemPrompt` as its instructions. `maxTokens` is the node's output
 * budget; `node` replaces node fields.
 */
export function claudeNode(
  id: string,
  systemPrompt: string,
  options: { maxTokens?: number; node?: Partial<SubCapabilityManifest> } = {},
): SubCapabilityManifest {
  const base = buildSubCapability(id);
  return {
    ...base,
    manifest: {
      ...base.manifest,
      prompt: { ...base.manifest.prompt, systemPrompt },
      model: { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, temperature: 0, maxTokens: options.maxTokens ?? CLAUDE_NODE_MAX_TOKENS },
    },
    ...options.node,
  };
}

/**
 * The production model adapter (the {@link LlmRouter} behind a
 * {@link RouterModelAdapter}) with `replay` as its configured Anthropic base,
 * so every Anthropic request goes there with the replay key, and router
 * retries off. `provider` is the provider the adapter claims; `'*'` serves
 * every node.
 */
export function claudeAdapter(replay: ClaudeReplay, provider = 'anthropic'): ModelAdapter {
  const router = new LlmRouter({ anthropicApiKey: REPLAY_API_KEY }, { anthropic: replay.url }, undefined, { retry: NO_RETRY });
  return new RouterModelAdapter({ complete: (request) => router.complete(request) }, provider);
}

/**
 * Executor dependencies that run Strands (tool-loop) nodes on the production
 * Anthropic model pointed at `replay`, with the node's output budget and SDK
 * retries off. The config lets the executor build its up-front graph of
 * Anthropic models without a real key.
 */
export function claudeDeps(replay: ClaudeReplay): { config: AppConfig; modelFactory: (node: SubCapabilityManifest) => Model<BaseModelConfig> } {
  return {
    config: buildTestConfig({ baseUrls: { anthropic: replay.url }, credentials: { anthropicApiKey: REPLAY_API_KEY } }),
    modelFactory: (node) => claudeModel(replay, node.manifest.model.maxTokens ?? CLAUDE_NODE_MAX_TOKENS),
  };
}

/** Evidence recorder that keeps every event for assertions. */
export class RecordingEvidence {
  readonly events: Array<{ eventType: string; stepId?: string | null; payload: unknown }> = [];
  record(input: { eventType: string; stepId?: string | null; payload: unknown }): void { this.events.push(input); }
  async flush(): Promise<void> {}

  payloads(eventType: string): Array<Record<string, unknown>> {
    return this.events.filter((event) => event.eventType === eventType).map((event) => event.payload as Record<string, unknown>);
  }
}
