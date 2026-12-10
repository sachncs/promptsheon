import type { Manifest, SubCapabilityManifest, SseEvent } from '@promptsheon/shared';
import type { Model, BaseModelConfig } from '@strands-agents/sdk';
import { ManifestGraphExecutor, type ExecuteOptions, type ExecutionTrace } from '../../src/agents/executor/executor.js';
import { SseHub } from '../../src/sse/hub.js';
import { ToolRegistry, type ToolAdapter, type ToolAuthorizer } from '../../src/application/execution-ports.js';
import { buildTestConfig } from './config.js';
import { buildSubCapability } from './manifest.js';

type Deps = ConstructorParameters<typeof ManifestGraphExecutor>[0];

/** In-memory checkpoint port recording every save, usable as `ExecuteOptions.checkpoints`. */
export class MemoryCheckpoints {
  readonly saved: Array<Parameters<NonNullable<ExecuteOptions['checkpoints']>['save']>[0]> = [];
  failSaveAfter = Number.POSITIVE_INFINITY;

  list(executionId: string): Array<{ stepId: string; state: 'completed' | 'failed'; output: string; metadata: Record<string, unknown> }> {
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
  const executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub, ...deps });
  return {
    executor,
    events,
    hub,
    kinds: () => events.map((event) => String((event.data as { kind?: string }).kind ?? event.type)),
  };
}

/** Registry holding the given tools plus a authorizer that allows all of them for any org. */
export function buildToolRegistry(tools: ToolAdapter[]): { registry: ToolRegistry; authorizer: ToolAuthorizer } {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return { registry, authorizer: { authorize: () => true } };
}

/** Tool adapter that records calls and returns `result(input)`. */
export function buildTool(name: string, result: (input: Record<string, unknown>) => unknown = () => 'ok'): ToolAdapter & { calls: Array<{ input: Record<string, unknown>; organizationId: string; idempotencyKey: string | undefined }> } {
  const calls: Array<{ input: Record<string, unknown>; organizationId: string; idempotencyKey: string | undefined }> = [];
  return {
    name,
    description: `tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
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

/** Provider name the scripted adapter registers under; nodes must use it to reach the adapter path. */
export const SCRIPTED_PROVIDER = 'scripted';

/** DAG node routed to the scripted adapter; `overrides` replace node fields. */
export function adapterNode(id: string, overrides: Partial<SubCapabilityManifest> = {}): SubCapabilityManifest {
  const base = buildSubCapability(id);
  return { ...base, manifest: { ...base.manifest, model: { ...base.manifest.model, provider: SCRIPTED_PROVIDER, modelId: 'scripted-model' } }, ...overrides };
}

/** Adapter whose invocations wait for `release()` or for the request signal to abort. */
export class GatedAdapter {
  constructor(readonly provider = SCRIPTED_PROVIDER) {}

  readonly started: string[] = [];
  private readonly gates: Array<() => void> = [];

  async invoke(request: { input: string; signal: AbortSignal }): Promise<{ text: string; promptTokens: number; completionTokens: number; costUsd: number }> {
    this.started.push(request.input);
    await new Promise<void>((resolve, reject) => {
      this.gates.push(resolve);
      request.signal.addEventListener('abort', () => reject(new Error('gated adapter aborted')), { once: true });
    });
    return { text: 'released', promptTokens: 1, completionTokens: 1, costUsd: 0 };
  }

  release(): void {
    for (const gate of this.gates.splice(0)) gate();
  }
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
