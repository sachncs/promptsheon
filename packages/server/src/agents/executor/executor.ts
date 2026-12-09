import type { AppConfig, Manifest } from '@promptsheon/shared';
import { Agent, type BaseModelConfig, type Model } from '@strands-agents/sdk';
import { SseHub } from '../../sse/hub.js';
import { buildGraph, buildHarnessNodeAgent, buildInvocationLimits } from './node-builder.js';
import { buildNodePrompt, resolveEdgeInputs, type UpstreamInput } from './prompt.js';
import { validateDag } from './dag-validator.js';
import { runAllGuardrails, type GuardrailBroadcast } from './guardrails.js';
import { NotFoundError } from '@promptsheon/shared';
import type { ManifestRepo } from '../../repos/manifest.js';
import { ChaosConfig, ChaosFailureError } from '../../hardening/chaos.js';
import { checkCostCap, recordCost, type CostLimitConfig } from '../../hardening/cost-caps.js';
import { findRedTeamMatches } from '../../hardening/redteam.js';
import { CircuitBreaker, ConcurrencyLimiter } from '../../application/execution-resilience.js';
import type { ModelAdapter, ToolAuthorizer, ToolRegistry } from '../../application/execution-ports.js';
import type { EvidenceRecorder } from '../../observability/evidence-sink.js';
import { hashTelemetry } from '../../observability/redaction.js';
import { computeCostUsd, type TokenUsage } from '../../llm/pricing.js';

export interface ExecutionTrace {
  executionId: string;
  manifestHash: string;
  status: 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt: string;
  nodeResults: Record<string, NodeRunResult>;
  totalCost: number;
  totalLatencyMs: number;
  totalTokens: number;
  error?: string;
  /** True when the wall-clock budget, not a node or the caller, ended the run. */
  timedOut?: boolean;
}

export interface NodeRunResult {
  nodeId: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  output: string;
  latencyMs: number;
  costUsd: number;
  totalTokens: number;
  error: string;
}

/**
 * Usage aggregated by a node run. The adapter path reports `costUsd`
 * directly; the Strands path reports token classes only.
 */
interface NodeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  costUsd?: number;
}

function toTokenUsage(usage: NodeUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
    cacheWriteInputTokens: usage.cacheWriteInputTokens ?? 0,
  };
}

/** Raised when the immutable execution wall-clock budget is exhausted. */
export class ExecutionTimeoutError extends Error {
  constructor() {
    super('execution wall-clock budget exhausted');
    this.name = 'ExecutionTimeoutError';
  }
}

/** A policy check (guardrail, red-team, cost cap) stopped a node; carries the reason shown to operators. */
class NodeBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeBlockedError';
  }
}

export interface ExecuteOptions {
  executionId: string;
  inputs: Record<string, unknown>;
  userId?: string;
  environment?: string;
  traceId?: string;
  signal?: AbortSignal;
  organizationId?: string;
  workspaceId?: string;
  toolRegistry?: ToolRegistry;
  toolAuthorizer?: ToolAuthorizer;
  /**
   * Optional trace_run id. If supplied, the metrics hooks mirror
   * per-node span rows under this trace; otherwise the execution
   * route creates one on the fly.
   */
  traceRunId?: string;
  checkpoints?: {
    list(executionId: string): Promise<Array<{ stepId: string; state: 'completed' | 'failed'; output: string }>> | Array<{ stepId: string; state: 'completed' | 'failed'; output: string }>;
    save(input: { executionId: string; stepId: string; state: 'completed' | 'failed'; output: string; metadata: Record<string, unknown> }): Promise<unknown> | unknown;
  };
}

/**
 * ManifestGraphExecutor — Strands Graph-based executor for a Manifest DAG.
 *
 * Per-node execution:
 * 1. Pre-guardrails run on inputs (block/warn/redact per spec.onFailure)
 * 2. Agent.invoke() with manifest.prompt + node.manifest.prompt + inputs
 * 3. Post-guardrails run on outputs
 * 4. NodeRunResult accumulated into ExecutionTrace
 *
 * Hooks:
 * - BeforeInvocationEvent runs all pre-guardrails
 * - AfterModelCallEvent runs all post-guardrails
 * - BeforeNodeCallEvent emits SSE start event
 * - AfterNodeCallEvent emits SSE complete event
 *
 * Streaming: emits one SSE event per node lifecycle transition.
 * Cancellation: caller passes AbortSignal via options.signal; loop checks
 * between nodes.
 */
export class ManifestGraphExecutor {
  /**
   * Process-local registry of agents currently in flight, keyed by
   * `<executionId>:<nodeId>`. Populated by `execute()` and cleared
   * when the execution finishes. Allows `POST /api/snapshots` to
   * resolve a running agent for `takeSnapshot` / `loadSnapshot`.
   */
  private readonly liveAgents = new Map<string, Agent>();
  private readonly providerCircuitBreakers = new Map<string, CircuitBreaker>();
  private readonly providerLimiters = new Map<string, ConcurrencyLimiter>();
  private readonly toolCircuitBreakers = new Map<string, CircuitBreaker>();
  private readonly toolLimiters = new Map<string, ConcurrencyLimiter>();

  constructor(
    private deps: {
      config: AppConfig;
      hub: SseHub;
      manifestRepo?: ManifestRepo;
      chaos?: ChaosConfig;
      costCap?: CostLimitConfig;
      costOrgId?: string;
      costCapabilityId?: string;
      traceRepo?: import('../../repos/trace.js').TraceRepo;
      modelAdapter?: ModelAdapter;
      toolRegistry?: ToolRegistry;
      toolAuthorizer?: ToolAuthorizer;
      providerConcurrencyLimit?: number;
      toolConcurrencyLimit?: number;
      evidence?: EvidenceRecorder;
      /** Overrides provider model construction for the Strands path (used to inject scripted models). */
      modelFactory?: (node: Manifest['nodes'][number]) => Model<BaseModelConfig>;
    },
  ) {}

  async execute(manifestHash: string, manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    const validation = validateDag(manifest);
    if (!validation.valid) {
      throw new NotFoundError(`invalid DAG: ${validation.errors.join('; ')}`, '');
    }

    const executionStartedAtMs = Date.now();
    const metricsHookCtx = this.deps.manifestRepo
      ? {
          executionId: options.executionId,
          manifestHash,
          manifestRepo: this.deps.manifestRepo,
          traceRepo: this.deps.traceRepo,
          traceRunId: options.traceRunId,
        }
      : undefined;
    // Validate the DAG before execution. Avoid constructing a second
    // provider-backed Strands graph when the provider-neutral adapter
    // owns model invocation; doing so can reject a valid configured
    // provider before the adapter is reached. The Graph is still built
    // when no adapter is supplied for the direct Strands execution path.
    // Per-node execution happens in the
    // loop below so the domain-specific guardrail/cost-cap/chaos/
    // metrics/SSE-event semantics can be applied between Strands
    // calls — a single Strands Graph.invoke() would drop all of
    // these observability + safety surfaces.
    if (!this.deps.modelAdapter) {
      buildGraph(manifest, this.deps.config, metricsHookCtx ? { metricsHookCtx } : {});
    }
    const startedAt = new Date().toISOString();
    const broadcast: GuardrailBroadcast = { hub: this.deps.hub, config: this.deps.config };

    const trace: ExecutionTrace = {
      executionId: options.executionId,
      manifestHash,
      status: 'completed',
      startedAt,
      endedAt: '',
      nodeResults: {},
      totalCost: 0,
      totalLatencyMs: 0,
      totalTokens: 0,
    };
    const recovered = new Map(
      (await options.checkpoints?.list(options.executionId) ?? [])
        .filter((checkpoint) => checkpoint.state === 'completed')
        .map((checkpoint) => [checkpoint.stepId, checkpoint.output]),
    );

    // One signal covers caller cancellation and the wall-clock budget so that
    // a timeout stops every in-flight sibling, not only the node that noticed.
    const budgetController = new AbortController();
    let timedOut = false;
    const expireBudget = (): void => {
      if (timedOut) return;
      timedOut = true;
      trace.timedOut = true;
      budgetController.abort(new ExecutionTimeoutError());
    };
    const budgetTimer = setTimeout(expireBudget, manifest.runtime.totalTimeoutMs);
    const runSignal = options.signal ? AbortSignal.any([options.signal, budgetController.signal]) : budgetController.signal;
    const assertWithinBudget = (): void => {
      if (Date.now() - executionStartedAtMs >= manifest.runtime.totalTimeoutMs) expireBudget();
      if (timedOut) throw new ExecutionTimeoutError();
    };

    this.deps.hub.broadcast({
      type: 'status',
      data: { kind: 'execution_start', executionId: options.executionId, manifestHash, manifestName: manifest.id, startedAt },
      timestamp: startedAt,
    });

    const upstreamFor = (node: Manifest['nodes'][number]): UpstreamInput[] =>
      manifest.edges
        .filter((edge) => edge.to === node.id)
        .flatMap((edge) => resolveEdgeInputs(edge, trace.nodeResults[edge.from]?.output ?? ''));

    const settleFailure = (node: Manifest['nodes'][number], status: 'failed' | 'cancelled', message: string, nodeStartedAt: number): void => {
      const result = trace.nodeResults[node.id]!;
      result.status = status;
      result.error = message;
      result.latencyMs = Date.now() - nodeStartedAt;
      if (status === 'failed') {
        trace.status = 'failed';
        trace.error ??= `node ${node.id} failed: ${message}`;
      } else if (trace.status === 'completed') {
        trace.status = 'cancelled';
        trace.error ??= `execution cancelled during node ${node.id}`;
      }
    };

    const runNode = async (node: Manifest['nodes'][number]): Promise<void> => {
      const nodeStartedAt = Date.now();
      trace.nodeResults[node.id] = {
        nodeId: node.id,
        status: 'running',
        output: '',
        latencyMs: 0,
        costUsd: 0,
        totalTokens: 0,
        error: '',
      };
      this.deps.hub.broadcast({
        type: 'status',
        data: { kind: 'node_start', executionId: options.executionId, nodeId: node.id },
        timestamp: new Date().toISOString(),
      });

      try {
        assertWithinBudget();
        runSignal.throwIfAborted();
        const upstream = upstreamFor(node);
        const preCheck = runAllGuardrails(node.preGuardrails, {
          manifest,
          nodeId: node.id,
          executionId: options.executionId,
          values: [JSON.stringify(options.inputs)],
          phase: 'pre',
        }, broadcast);
        this.recordEvidence(options, manifestHash, node.id, 'guardrail.decided', {
          phase: 'pre',
          allowed: preCheck.allowed,
          guardrailCount: node.preGuardrails.length,
        });

        // Red-team scan: any configured pattern matching the inputs blocks
        // the node. The pattern set is global — see `hardening/redteam.ts` —
        // so the scan never depends on optional cost-cap configuration.
        const redteamHits = findRedTeamMatches(JSON.stringify(options.inputs)).map((hit) => hit.pattern.name);
        if (redteamHits.length > 0) {
          this.deps.hub.broadcast({
            type: 'error',
            data: { kind: 'redteam_blocked', executionId: options.executionId, nodeId: node.id, patterns: redteamHits },
            timestamp: new Date().toISOString(),
          });
          throw new NodeBlockedError(`red-team pattern matched: ${redteamHits.join(', ')}`);
        }

        // Pre-invocation cost-cap check. Per-org / per-capability / per-invocation.
        if (this.deps.costCap) {
          const estimatedTokens = JSON.stringify(options.inputs).length / 4;
          const estimatedCost = computeCostUsd(node.manifest.model.modelId, { inputTokens: estimatedTokens, outputTokens: 0 }) ?? 0;
          const capResult = checkCostCap(
            {
              orgId: this.deps.costOrgId ?? 'unknown',
              capabilityId: this.deps.costCapabilityId ?? manifest.metadata['capabilityId'] as string ?? 'unknown',
              estimatedCostUsd: estimatedCost,
              config: this.deps.costCap,
            },
            { allowFailover: false },
          );
          if (!capResult.allowed) {
            this.deps.hub.broadcast({
              type: 'error',
              data: { kind: 'cost_cap_blocked', executionId: options.executionId, nodeId: node.id, reason: capResult.reason },
              timestamp: new Date().toISOString(),
            });
            throw new NodeBlockedError(`cost-cap: ${capResult.reason}`);
          }
        }

        if (!preCheck.allowed) throw new NodeBlockedError('pre-guardrail blocked');

        const chaosFailure = this.deps.chaos?.shouldFail(node.id);
        if (chaosFailure) {
          if (chaosFailure.kind === 'timeout' && chaosFailure.delayMs) {
            await new Promise((resolve) => setTimeout(resolve, chaosFailure.delayMs));
          }
          throw new ChaosFailureError(node.id, chaosFailure);
        }

        const perNodeHookCtx = metricsHookCtx
          ? { ...metricsHookCtx, invocationStartedAt: Date.now() }
          : undefined;
        const agentKey = `${options.executionId}:${node.id}`;
        const limits = buildInvocationLimits(node.limits);
        const provider = node.manifest.model.provider;
        const breaker = this.providerCircuitBreakers.get(provider) ?? new CircuitBreaker(`durable-provider:${provider}`);
        this.providerCircuitBreakers.set(provider, breaker);
        const providerLimiter = this.providerLimiters.get(provider) ?? new ConcurrencyLimiter(this.deps.providerConcurrencyLimit ?? 8);
        this.providerLimiters.set(provider, providerLimiter);
        const redactedInputs = preCheck.redactedValues[0];
        const prompt = buildNodePrompt(node, typeof redactedInputs === 'string' ? redactedInputs : JSON.stringify(options.inputs), upstream);
        let result: unknown;
        if (this.deps.modelAdapter && node.manifest.tools.length === 0 && (this.deps.modelAdapter.provider === '*' || this.deps.modelAdapter.provider === provider)) {
          const modelStartedAt = Date.now();
          const modelSpan = this.openSpan(options, node.id, 'llm', {
            provider,
            model: node.manifest.model.modelId,
            inputLength: prompt.length,
          });
          let response;
          try {
            response = await providerLimiter.run(() => breaker.execute(() => this.deps.modelAdapter!.invoke({
              provider,
              model: node.manifest.model.modelId,
              systemPrompt: '',
              input: prompt,
              maxOutputTokens: node.manifest.model.maxTokens ?? node.limits.outputTokens ?? 4096,
              temperature: node.manifest.model.temperature ?? 0,
              signal: runSignal,
            })), runSignal);
            this.closeSpan(modelSpan, 'ok', {
              model: node.manifest.model.modelId,
              promptTokens: response.promptTokens,
              completionTokens: response.completionTokens,
              totalTokens: response.promptTokens + response.completionTokens,
              costUsd: response.costUsd,
            });
          } catch (error) {
            this.closeSpan(modelSpan, 'error');
            throw error;
          }
          this.recordEvidence(options, manifestHash, node.id, 'model.called', {
            provider,
            model: node.manifest.model.modelId,
            promptLength: prompt.length,
            inputHash: hashTelemetry(prompt),
            outputLength: response.text.length,
            outputHash: hashTelemetry(response.text),
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            costUsd: response.costUsd,
            latencyMs: Date.now() - modelStartedAt,
            providerRequestId: response.providerRequestId,
          });
          result = {
            lastMessage: { content: [{ type: 'textBlock', text: response.text }] },
            metrics: { accumulatedUsage: { totalTokens: response.promptTokens + response.completionTokens, costUsd: response.costUsd } },
          };
        } else {
          const toolRegistry = options.toolRegistry ?? this.deps.toolRegistry;
          const toolAuthorizer = options.toolAuthorizer ?? this.deps.toolAuthorizer;
          const toolAdapters = toolRegistry
            ? node.manifest.tools.map((tool) => toolRegistry.get(tool.name)).filter((tool): tool is NonNullable<typeof tool> => tool !== null)
            : [];
          const agent = await buildHarnessNodeAgent(node, this.deps.config, {
            ...(this.deps.modelFactory ? { model: this.deps.modelFactory(node) } : {}),
            ...(perNodeHookCtx ? { metricsHookCtx: perNodeHookCtx } : {}),
            toolAdapters,
            ...(toolRegistry && toolAuthorizer && options.organizationId ? {
              invokeTool: (name, input, signal, _toolUseId) => {
                const toolKey = `${provider}:${name}`;
                const toolBreaker = this.toolCircuitBreakers.get(toolKey) ?? new CircuitBreaker(`durable-tool:${toolKey}`);
                this.toolCircuitBreakers.set(toolKey, toolBreaker);
                const toolLimiter = this.toolLimiters.get(toolKey) ?? new ConcurrencyLimiter(this.deps.toolConcurrencyLimit ?? 16);
                this.toolLimiters.set(toolKey, toolLimiter);
                return toolLimiter.run(
                  async () => {
                    const toolStartedAt = Date.now();
                    const toolSpan = this.openSpan(options, node.id, 'tool', { name });
                    try {
                      const result = await toolBreaker.execute(() => toolRegistry.invoke(name, input, {
                        organizationId: options.organizationId!,
                        executionId: options.executionId,
                        signal,
                      }, toolAuthorizer));
                      this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: true, inputHash: hashTelemetry(input), latencyMs: Date.now() - toolStartedAt });
                      this.closeSpan(toolSpan, 'ok');
                      return result;
                    } catch (error) {
                      this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: false, inputHash: hashTelemetry(input), latencyMs: Date.now() - toolStartedAt, error: error instanceof Error ? error.name : 'unknown' });
                      this.closeSpan(toolSpan, 'error');
                      throw error;
                    }
                  },
                  signal,
                );
              },
            } : {}),
          });
          this.liveAgents.set(agentKey, agent);
          try {
            result = await providerLimiter.run(
              () => breaker.execute(() => agent.invoke(prompt, { ...(limits ? { limits } : {}), cancelSignal: runSignal })),
              runSignal,
            );
          } finally {
            this.liveAgents.delete(agentKey);
          }
        }
        assertWithinBudget();
        const outputText = this.extractText(result);
        const metrics = (result as { metrics?: { accumulatedUsage?: NodeUsage } }).metrics;
        const totalTokens = metrics?.accumulatedUsage?.totalTokens ?? 0;

        const postCheck = runAllGuardrails(node.postGuardrails, {
          manifest,
          nodeId: node.id,
          executionId: options.executionId,
          values: [outputText],
          phase: 'post',
        }, broadcast);
        this.recordEvidence(options, manifestHash, node.id, 'guardrail.decided', {
          phase: 'post',
          allowed: postCheck.allowed,
          guardrailCount: node.postGuardrails.length,
          outputLength: outputText.length,
          outputHash: hashTelemetry(outputText),
        });
        if (!postCheck.allowed) throw new NodeBlockedError('post-guardrail blocked');

        const redactedOutput = postCheck.redactedValues[0];
        const finalOutput = typeof redactedOutput === 'string' ? redactedOutput : outputText;
        const latencyMs = Date.now() - nodeStartedAt;
        const usage = metrics?.accumulatedUsage;
        const cost = usage?.costUsd
          ?? (usage ? computeCostUsd(node.manifest.model.modelId, toTokenUsage(usage)) : undefined)
          ?? 0;

        trace.nodeResults[node.id] = {
          nodeId: node.id,
          status: 'completed',
          output: finalOutput,
          latencyMs,
          costUsd: cost,
          totalTokens,
          error: '',
        };
        trace.totalCost += cost;
        trace.totalLatencyMs += latencyMs;
        trace.totalTokens += totalTokens;
        await options.checkpoints?.save({
          executionId: options.executionId,
          stepId: node.id,
          state: 'completed',
          output: finalOutput,
          metadata: { totalTokens, latencyMs, costUsd: cost },
        });

        if (this.deps.costCap) {
          recordCost(
            this.deps.costOrgId ?? 'unknown',
            this.deps.costCapabilityId ?? manifest.metadata['capabilityId'] as string ?? 'unknown',
            cost,
            this.deps.costCap,
          );
        }

        this.deps.hub.broadcast({
          type: 'status',
          data: { kind: 'node_complete', executionId: options.executionId, nodeId: node.id, latencyMs, totalTokens },
          timestamp: new Date().toISOString(),
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (timedOut) {
          settleFailure(node, 'failed', new ExecutionTimeoutError().message, nodeStartedAt);
        } else if (options.signal?.aborted) {
          settleFailure(node, 'cancelled', 'execution cancelled', nodeStartedAt);
        } else {
          settleFailure(node, 'failed', message, nodeStartedAt);
        }
        const failure = trace.nodeResults[node.id]!;
        if (failure.status === 'cancelled') {
          this.deps.hub.broadcast({
            type: 'status',
            data: { kind: 'node_cancelled', executionId: options.executionId, nodeId: node.id },
            timestamp: new Date().toISOString(),
          });
          return;
        }
        this.deps.hub.broadcast({
          type: 'error',
          data: { kind: 'node_failed', executionId: options.executionId, nodeId: node.id, error: failure.error },
          timestamp: new Date().toISOString(),
        });
        await this.saveFailedCheckpoint(options, node.id, failure.error);
      }
    };

    const pending = new Map(manifest.nodes.map((node) => [node.id, node]));
    const completed = new Set<string>();
    for (const node of manifest.nodes) {
      const output = recovered.get(node.id);
      if (output === undefined) continue;
      trace.nodeResults[node.id] = { nodeId: node.id, status: 'completed', output, latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' };
      pending.delete(node.id);
      completed.add(node.id);
    }
    try {
      while (pending.size > 0 && trace.status === 'completed') {
        if (runSignal.aborted) {
          trace.status = timedOut ? 'failed' : 'cancelled';
          trace.error ??= timedOut ? new ExecutionTimeoutError().message : 'execution cancelled';
          break;
        }
        const ready = [...pending.values()].filter((node) =>
          manifest.edges.filter((edge) => edge.to === node.id).every((edge) => completed.has(edge.from)),
        );
        if (ready.length === 0) {
          trace.status = 'failed';
          trace.error = 'DAG scheduler could not resolve dependencies';
          break;
        }
        const batch = ready.slice(0, Math.max(1, manifest.runtime.concurrencyLimit));
        await Promise.all(batch.map(async (node) => {
          await runNode(node);
          pending.delete(node.id);
          if (trace.nodeResults[node.id]?.status === 'completed') completed.add(node.id);
        }));
      }
    } catch (error) {
      trace.status = 'failed';
      trace.error ??= error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      clearTimeout(budgetTimer);
      trace.endedAt = new Date().toISOString();
      this.deps.hub.broadcast({
        type: 'complete',
        data: { kind: 'execution_complete', executionId: options.executionId, status: trace.status, totalCost: trace.totalCost, totalLatencyMs: trace.totalLatencyMs, endedAt: trace.endedAt },
        timestamp: trace.endedAt,
      });
    }
    return trace;
  }

  /** Persists a failed step so operators can see why a resume re-runs it; never masks the original failure. */
  private async saveFailedCheckpoint(options: ExecuteOptions, nodeId: string, error: string): Promise<void> {
    try {
      await options.checkpoints?.save({ executionId: options.executionId, stepId: nodeId, state: 'failed', output: '', metadata: { error } });
    } catch {
      // The node failure is already recorded on the trace; a failed-checkpoint write must not replace it.
    }
  }

  private recordEvidence(
    options: ExecuteOptions,
    agentHash: string,
    stepId: string,
    eventType: 'model.called' | 'tool.called' | 'guardrail.decided',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.deps.evidence?.record({
        eventType,
        organizationId: options.organizationId ?? 'unscoped',
        workspaceId: options.workspaceId ?? null,
        correlationId: options.executionId,
        traceId: options.traceRunId ?? null,
        // Execution evidence is emitted while the run is in flight. The
        // execution row is persisted after the runner returns, so attaching
        // the foreign key here would make SQLite reject and drop the event.
        // correlationId retains the exact execution lineage until a durable
        // event-linking operation is available.
        executionId: null,
        agentHash,
        stepId,
        payload,
      });
    } catch {
      // Telemetry is best-effort and must never change execution semantics.
    }
  }

  private openSpan(
    options: ExecuteOptions,
    stepId: string,
    kind: 'llm' | 'tool',
    attributes: Record<string, unknown>,
  ): { id: string } | undefined {
    if (!this.deps.traceRepo || !options.traceRunId) return undefined;
    try {
      const span = this.deps.traceRepo.addSpan({
        traceRunId: options.traceRunId,
        name: `${kind}:${stepId}`,
        kind,
        attributes: { executionId: options.executionId, stepId, ...attributes },
      });
      return { id: span.id };
    } catch {
      return undefined;
    }
  }

  private closeSpan(
    span: { id: string } | undefined,
    status: 'ok' | 'error',
    metadata: { model?: string; promptTokens?: number; completionTokens?: number; totalTokens?: number; costUsd?: number } = {},
  ): void {
    if (!span || !this.deps.traceRepo) return;
    try {
      this.deps.traceRepo.finishSpan(span.id, { status, ...metadata });
    } catch {
      // Trace persistence is best-effort and must never alter execution.
    }
  }

  /**
   * Resolve a live agent by `executionId:nodeId` for snapshot/restore.
   * Returns null if the agent is not currently in flight.
   */
  getLiveAgent(executionId: string, nodeId: string): Agent | null {
    return this.liveAgents.get(`${executionId}:${nodeId}`) ?? null;
  }

  private extractText(result: unknown): string {
    const r = result as { lastMessage?: { content?: Array<{ type: string; text?: string }> } };
    if (!r.lastMessage?.content) return '';
    return r.lastMessage.content
      .filter((b) => b.type === 'textBlock')
      .map((b) => b.text ?? '')
      .join('');
  }
}
