import {
  Agent,
  AfterInvocationEvent,
  BeforeInvocationEvent,
  BeforeToolCallEvent,
  ConstantBackoff,
  DefaultModelRetryStrategy,
  ExponentialBackoff,
  FunctionTool,
  Graph,
  LinearBackoff,
  SlidingWindowConversationManager,
  SummarizingConversationManager,
} from '@strands-agents/sdk';
import type { BaseModelConfig, Graph as GraphType, HookCallback, Model } from '@strands-agents/sdk';
import { createHarness } from '@strands-agents/harness';
import type { AppConfig, Manifest, SubCapabilityManifest } from '@promptsheon/shared';
import { cacheConversation, createModel } from '../model.js';
import { orderingEdges, validateDag } from './dag-validator.js';
import { NotFoundError, truncateUtf16 } from '@promptsheon/shared';
import { createMetricsHook, type MetricsHookContext } from '../../observability/metrics-hooks.js';
import type { ToolAdapter } from '../../application/execution-ports.js';
import { modelToolName } from '../../tools/model-tool-name.js';

/**
 * Invokes a registered tool on behalf of a model tool call. Implementations
 * own authorization, tenancy and accounting; `toolUseId` identifies the model
 * call so the executor can derive an idempotency key.
 */
export type NodeToolInvoker = (
  name: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
  toolUseId: string,
) => Promise<unknown>;

/**
 * Upper bound, in UTF-16 code units, of a tool result fed back to the model.
 * Larger results are truncated so one tool cannot exhaust the context window.
 */
export const MAX_TOOL_OUTPUT_CHARS = 32_768;

/**
 * Per-node dependencies for building a Strands agent: the model, metrics hook context, extra hooks,
 * tool adapters and the tool invoker that applies breakers and limits.
 */
export interface BuildNodeAgentOptions {
  /** Pre-built model for the node; defaults to the provider named by the node manifest. */
  model?: Model<BaseModelConfig>;
  metricsHookCtx?: MetricsHookContext;
  extraHooks?: HookCallback<BeforeInvocationEvent | AfterInvocationEvent>[];
  toolAdapters?: readonly ToolAdapter[];
  /**
   * Authorized tool entry point. When absent, every adapter tool call is
   * rejected: tools never run without an authorization boundary.
   */
  invokeTool?: NodeToolInvoker;
  /** Told when a tool result is cut to fit the context window, with how much the model will not see. */
  onToolOutputTruncated?: (signal: { tool: string; omittedCharacters: number }) => void;
}

/**
 * Convert a SubCapabilityManifest into a fully-configured Strands Agent:
 * - model from manifest.model
 * - systemPrompt from manifest.prompt
 * - hooks from manifest.hooks
 * - retry strategy from manifest.retry
 * - conversation manager from manifest.conversationManager
 * - limits from manifest.limits
 *
 * When `metricsHookCtx` is provided, an `AfterInvocationEvent` hook is
 * registered to capture `accumulatedUsage` tokens and persist them as
 * a `node_runs` row.
 *
 * Tools and MCP server attachment happen at the Graph level (Strands limitation:
 * Agents accept only `tools` at construction, MCP is bound per-invocation).
 */
export function buildNodeAgent(
  node: SubCapabilityManifest,
  config: AppConfig,
  options: BuildNodeAgentOptions = {},
): Agent {
  const conv = buildConversationManager(node.conversationManager);
  const retry = buildRetryStrategy(node.retry);
  const tools = buildNodeTools(node, options);
  const model = options.model ?? createModel(config, node.manifest.model);
  // With tools the agent calls the model once per turn, re-sending every earlier turn.
  if (tools.length > 0) cacheConversation(model);
  const agent = new Agent({
    id: node.id,
    model,
    systemPrompt: node.manifest.prompt.systemPrompt,
    tools,
    // Node output belongs in traces and evidence, never on the server's stdout.
    printer: false,
    ...(conv ? { conversationManager: conv } : {}),
    ...(retry ? { retryStrategy: retry } : {}),
  });

  configureNodeAgent(agent, node, options);
  return agent;
}

/**
 * Build a node with Strands' first-party Harness defaults while retaining
 * Promptsheon's manifest-owned tool and permission boundaries.
 */
export async function buildHarnessNodeAgent(
  node: SubCapabilityManifest,
  config: AppConfig,
  options: BuildNodeAgentOptions = {},
): Promise<Agent> {
  const conv = buildConversationManager(node.conversationManager);
  const retry = buildRetryStrategy(node.retry);
  const tools = buildNodeTools(node, options);
  const model = options.model ?? createModel(config, node.manifest.model);
  // With tools the agent calls the model once per turn, re-sending every earlier turn.
  if (tools.length > 0) cacheConversation(model);
  const agent = await createHarness({
    id: node.id,
    model,
    systemPrompt: node.manifest.prompt.systemPrompt,
    tools,
    // Node output belongs in traces and evidence, never on the server's stdout.
    printer: false,
    builtinTools: [],
    builtinPlugins: [],
    session: false,
    memory: false,
    skills: false,
    contextManager: false,
    backgroundTasks: false,
    ...(conv ? { conversationManager: conv } : {}),
    ...(retry ? { retryStrategy: retry } : {}),
  });

  configureNodeAgent(agent, node, options);
  return agent;
}

function buildNodeTools(node: SubCapabilityManifest, options: BuildNodeAgentOptions): FunctionTool[] {
  const adapters = new Map((options.toolAdapters ?? []).map((tool) => [tool.name, tool]));
  const adapterTools = node.manifest.tools
    .map((spec) => adapters.get(spec.name))
    .filter((tool): tool is ToolAdapter => tool !== undefined)
    .map((tool) => new FunctionTool({
      name: modelToolName(tool.name),
      description: tool.description,
      inputSchema: tool.inputSchema,
      callback: async (input, context) => {
        if (!options.invokeTool) {
          throw new Error(`tool authorization unavailable: ${tool.name} was not invoked`);
        }
        const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
        const output = await options.invokeTool(tool.name, record, context.cancelSignal, context.toolUse.toolUseId);
        const serialized = JSON.stringify(output) ?? 'null';
        if (serialized.length > MAX_TOOL_OUTPUT_CHARS) {
          options.onToolOutputTruncated?.({ tool: tool.name, omittedCharacters: serialized.length - MAX_TOOL_OUTPUT_CHARS });
        }
        return capToolOutput(serialized);
      },
    }));

  return adapterTools;
}

function capToolOutput(serialized: string): string {
  if (serialized.length <= MAX_TOOL_OUTPUT_CHARS) return serialized;
  const omitted = serialized.length - MAX_TOOL_OUTPUT_CHARS;
  return `${truncateUtf16(serialized, MAX_TOOL_OUTPUT_CHARS)}...[truncated ${omitted} characters]`;
}

function configureNodeAgent(agent: Agent, node: SubCapabilityManifest, options: BuildNodeAgentOptions): void {
  if (options.metricsHookCtx) {
    const cb = createMetricsHook(options.metricsHookCtx);
    agent.addHook(AfterInvocationEvent, cb);
  }
  for (const cb of options.extraHooks ?? []) {
    if (cb.length <= 1) {
      agent.addHook(AfterInvocationEvent, cb as HookCallback<AfterInvocationEvent>);
    } else {
      agent.addHook(BeforeInvocationEvent, cb as HookCallback<BeforeInvocationEvent>);
    }
  }
  const allowedTools = node.manifest.metadata['allowedTools'];
  if (Array.isArray(allowedTools)) {
    // The model calls tools by their model-facing names; compare in that space.
    const allowed = new Set(allowedTools.filter((tool): tool is string => typeof tool === 'string').map(modelToolName));
    agent.addHook(BeforeToolCallEvent, (event) => {
      if (!allowed.has(event.toolUse.name)) event.cancel = `tool permission denied: ${event.toolUse.name}`;
    });
  }

}

/**
 * Converts a node's turn and token limits into the invocation limits the agent enforces, leaving
 * unset limits unset.
 */
export function buildInvocationLimits(config: { turns?: number; outputTokens?: number; totalTokens?: number }): { turns?: number; outputTokens?: number; totalTokens?: number } | undefined {
  if (!config.turns && !config.outputTokens && !config.totalTokens) return undefined;
  return {
    ...(config.turns ? { turns: config.turns } : {}),
    ...(config.outputTokens ? { outputTokens: config.outputTokens } : {}),
    ...(config.totalTokens ? { totalTokens: config.totalTokens } : {}),
  };
}

/**
 * The node's conversation manager. A summarizing manager summarizes the
 * oldest messages with the node's own model, so the summary call is billed
 * and capped like every other call of the node; `windowSize` is how many
 * recent messages it always keeps.
 */
function buildConversationManager(config: { kind: 'sliding-window' | 'summarizing'; windowSize?: number; summaryRatio?: number }) {
  if (config.kind === 'sliding-window') {
    return new SlidingWindowConversationManager({ windowSize: config.windowSize ?? 20 });
  }
  return new SummarizingConversationManager({
    ...(config.summaryRatio === undefined ? {} : { summaryRatio: config.summaryRatio }),
    ...(config.windowSize === undefined ? {} : { preserveRecentMessages: config.windowSize }),
  });
}

/**
 * Maps the manifest retry spec onto the SDK's model retry strategy. The SDK
 * only retries errors it classifies as throttling, so this bounds provider
 * back-pressure retries without re-running tool turns.
 */
function buildRetryStrategy(config: { kind: 'constant' | 'linear' | 'exponential'; maxAttempts: number; baseDelayMs: number; maxDelayMs: number }) {
  const backoff = config.kind === 'constant'
    ? new ConstantBackoff({ delayMs: config.baseDelayMs })
    : config.kind === 'linear'
      ? new LinearBackoff({ baseMs: config.baseDelayMs, maxMs: config.maxDelayMs })
      : new ExponentialBackoff({ baseMs: config.baseDelayMs, maxMs: config.maxDelayMs });
  return new DefaultModelRetryStrategy({ maxAttempts: Math.max(1, config.maxAttempts), backoff });
}

/**
 * Build a Strands Graph from a Manifest DAG.
 *
 * Throws NotFoundError if the DAG is invalid (caught by global error handler
 * to return 404/422 depending on context).
 *
 * When `metricsHookCtx` is provided, every node agent gets the metrics
 * persistence hook registered (see `buildNodeAgent`).
 */
export function buildGraph(
  manifest: Manifest,
  config: AppConfig,
  options: BuildNodeAgentOptions = {},
): GraphType {
  const validation = validateDag(manifest);
  if (!validation.valid) {
    throw new NotFoundError(`invalid DAG: ${validation.errors.join('; ')}`, '');
  }

  const agents = manifest.nodes.map((node) => buildNodeAgent(node, config, options));

  const edges: [string, string][] = orderingEdges(manifest).map((e) => [e.from, e.to]);

  const sources = findRootNodes(manifest);

  return new Graph({
    nodes: agents,
    edges,
    sources,
    maxSteps: Math.max(manifest.nodes.length * 2, 10),
    timeout: manifest.runtime.totalTimeoutMs,
    nodeTimeout: manifest.runtime.nodeTimeoutMs,
  });
}

function findRootNodes(manifest: Manifest): string[] {
  const incoming = new Set<string>();
  for (const edge of orderingEdges(manifest)) {
    incoming.add(edge.to);
  }
  return manifest.nodes.filter((n) => !incoming.has(n.id)).map((n) => n.id);
}
