import { describe, it, expect } from 'vitest';
import { validateDag } from '../src/agents/executor/dag-validator.js';
import { buildHarnessNodeAgent, buildNodeAgent, buildGraph, buildInvocationLimits, MAX_TOOL_OUTPUT_CHARS } from '../src/agents/executor/node-builder.js';
import { FunctionTool, SummarizingConversationManager, type ToolContext } from '@strands-agents/sdk';
import { ToolRegistry, type ToolAdapter } from '../src/application/execution-ports.js';
import type { AppConfig, Manifest, SubCapabilityManifest } from '@promptsheon/shared';
import { buildTestConfig } from './helpers/config.js';

function buildConfig(): AppConfig {
  return buildTestConfig();
}

function buildLeafManifest(id: string, version = 1): SubCapabilityManifest {
  return {
    id,
    name: id,
    description: '',
    goal: 'g',
    manifest: {
      id: `${id}-leaf`,
      version,
      prompt: { systemPrompt: 'x', userTemplate: '' },
      model: { provider: 'anthropic', modelId: 'claude-haiku-5-5', temperature: 0.7, maxTokens: 100 },
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 1000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
      context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
      memory: { enabled: false, type: 'stateless' },
      guardrails: { pre: [], post: [] },
      tools: [],
      mcpServers: [],
      evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
      nodes: [],
      edges: [],
      metadata: {},
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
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

function buildTopManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    id: 'm1',
    version: 1,
    prompt: { systemPrompt: 'x', userTemplate: '' },
    model: { provider: 'anthropic', modelId: 'claude-haiku-5-5', temperature: 0.7, maxTokens: 100 },
    runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
    nodes: [],
    edges: [],
    metadata: {},
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('validateDag', () => {
  it('returns valid for a linear chain', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('b', 1)],
      edges: [{ from: 'a', to: 'b', mapping: {} }],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('returns valid for parallel branches', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('b', 1), buildLeafManifest('c', 1)],
      edges: [
        { from: 'a', to: 'b', mapping: {} },
        { from: 'a', to: 'c', mapping: {} },
      ],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(true);
  });

  it('detects duplicate node ids', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('a', 2)],
      edges: [],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('duplicate'))).toBe(true);
  });

  it('detects self-loop', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a')],
      edges: [{ from: 'a', to: 'a', mapping: {} }],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('self-loop'))).toBe(true);
  });

  it('detects direct cycle', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('b', 1)],
      edges: [
        { from: 'a', to: 'b', mapping: {} },
        { from: 'b', to: 'a', mapping: {} },
      ],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('cycle'))).toBe(true);
  });

  it('detects transitive cycle', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('b', 1), buildLeafManifest('c', 1)],
      edges: [
        { from: 'a', to: 'b', mapping: {} },
        { from: 'b', to: 'c', mapping: {} },
        { from: 'c', to: 'a', mapping: {} },
      ],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
  });

  it('detects dangling source edge', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a')],
      edges: [{ from: 'nonexistent', to: 'a', mapping: {} }],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('missing source'))).toBe(true);
  });

  it('detects dangling target edge', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a')],
      edges: [{ from: 'a', to: 'nonexistent', mapping: {} }],
    });
    const result = validateDag(m);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('missing target'))).toBe(true);
  });

  it('checks dependsOn entries like edges: a missing node or a cycle is an error', () => {
    const dangling = buildTopManifest({ nodes: [{ ...buildLeafManifest('a'), dependsOn: ['ghost'] }] });
    expect(validateDag(dangling).valid).toBe(false);
    expect(validateDag(dangling).errors.join(' ')).toContain('ghost');

    const cycle = buildTopManifest({
      nodes: [{ ...buildLeafManifest('a'), dependsOn: ['b'] }, buildLeafManifest('b')],
      edges: [{ from: 'a', to: 'b', mapping: {} }],
    });
    expect(validateDag(cycle).valid).toBe(false);

    const ordered = buildTopManifest({ nodes: [buildLeafManifest('a'), { ...buildLeafManifest('b'), dependsOn: ['a'] }] });
    expect(validateDag(ordered)).toEqual({ valid: true, errors: [] });
  });

  it('refuses memory or state the runtime does not provide instead of running stateless', () => {
    const memory = buildTopManifest({ memory: { enabled: true, type: 'persistent' }, nodes: [buildLeafManifest('a')] });
    expect(validateDag(memory).errors).toEqual(["memory type 'persistent' is not supported; use 'stateless'"]);

    const state = buildTopManifest({ nodes: [{ ...buildLeafManifest('a'), state: { enabled: true, type: 'session' } }] });
    expect(validateDag(state).errors).toEqual(["node a: state type 'session' is not supported; use 'stateless'"]);

    const disabled = buildTopManifest({ memory: { enabled: false, type: 'persistent' }, nodes: [buildLeafManifest('a')] });
    expect(validateDag(disabled).valid).toBe(true);
  });
});

describe('buildNodeAgent', () => {
  it('constructs a Strands Agent from a SubCapabilityManifest', () => {
    const node = buildLeafManifest('test-node');
    const agent = buildNodeAgent(node, buildConfig());
    expect(agent).toBeDefined();
  });

  it('constructs an agent with a declared tool permission boundary', () => {
    const node = buildLeafManifest('restricted-node');
    node.manifest.metadata = { allowedTools: ['approved-tool'] };
    expect(buildNodeAgent(node, buildConfig())).toBeDefined();
  });

  it('constructs the production runtime through Strands Harness without implicit capabilities', async () => {
    const agent = await buildHarnessNodeAgent(buildLeafManifest('harness-node'), buildConfig());
    expect(agent).toBeDefined();
    expect(agent.tools).toHaveLength(0);
  });

  it('invokes a registered adapter through the agent tool bridge', async () => {
    const node = buildLeafManifest('adapter-node');
    node.manifest.tools = [{ name: 'search', description: 'Search', inputSchema: { type: 'object' }, config: {} }];
    const registry = new ToolRegistry();
    const calls: Array<{ organizationId: string; executionId: string }> = [];
    const adapter: ToolAdapter = {
      name: 'search',
      description: 'Search',
      inputSchema: { type: 'object' },
      invoke: async (input, context) => {
        calls.push({ organizationId: context.organizationId, executionId: context.executionId });
        return { result: input['query'] };
      },
    };
    registry.register(adapter);
    const agent = buildNodeAgent(node, buildConfig(), {
      toolAdapters: [adapter],
      invokeTool: (name, input, signal) => registry.invoke(name, input, {
        organizationId: 'org-1',
        executionId: 'run-1',
        signal,
      }, { authorize: (toolName, organizationId, executionId) => toolName === 'search' && organizationId === 'org-1' && executionId === 'run-1' }),
    });
    const tool = agent.tools.find((candidate) => candidate instanceof FunctionTool);
    if (!(tool instanceof FunctionTool)) throw new Error('adapter tool was not registered');
    const context: ToolContext = {
      agent,
      cancelSignal: new AbortController().signal,
      invocationState: {},
      toolUse: { name: 'search', toolUseId: 'tool-1', input: { query: 'hello' } },
      interrupt: () => {
        throw new Error('the adapter tool bridge never interrupts');
      },
    };
    const result = await tool.invoke({ query: 'hello' }, context);
    expect(result).toBe(JSON.stringify({ result: 'hello' }));
    expect(calls).toEqual([{ organizationId: 'org-1', executionId: 'run-1' }]);
  });

  it('reports a tool result cut to fit the context window, with how much was left out', async () => {
    const node = buildLeafManifest('big-output-node');
    node.manifest.tools = [{ name: 'dump', description: 'Dump', inputSchema: { type: 'object' }, config: {} }];
    const adapter: ToolAdapter = { name: 'dump', description: 'Dump', inputSchema: { type: 'object' }, invoke: async () => 'x'.repeat(MAX_TOOL_OUTPUT_CHARS + 100) };
    const truncations: Array<{ tool: string; omittedCharacters: number }> = [];
    const agent = buildNodeAgent(node, buildConfig(), {
      toolAdapters: [adapter],
      invokeTool: (_name, input) => adapter.invoke(input, { organizationId: 'org-1', executionId: 'run-1', signal: new AbortController().signal }),
      onToolOutputTruncated: (signal) => { truncations.push(signal); },
    });
    const tool = agent.tools.find((candidate) => candidate instanceof FunctionTool);
    if (!(tool instanceof FunctionTool)) throw new Error('adapter tool was not registered');
    const result = await tool.invoke({}, {
      agent,
      cancelSignal: new AbortController().signal,
      invocationState: {},
      toolUse: { name: 'dump', toolUseId: 'tool-1', input: {} },
      interrupt: () => { throw new Error('the adapter tool bridge never interrupts'); },
    });
    // The serialized string carries two quote characters beyond the raw output.
    expect(truncations).toEqual([{ tool: 'dump', omittedCharacters: 102 }]);
    expect(String(result)).toMatch(/\[truncated 102 characters\]$/);
  });
});

describe('buildNodeAgent conversation manager', () => {
  it('gives a summarizing node a summarizing manager that keeps the window of recent messages', () => {
    const node = { ...buildLeafManifest('a'), conversationManager: { kind: 'summarizing' as const, windowSize: 6, summaryRatio: 0.5 } };
    const agent = buildNodeAgent(node, buildConfig());
    const manager = (agent as unknown as { _conversationManager: unknown })._conversationManager;
    expect(manager).toBeInstanceOf(SummarizingConversationManager);
    expect(manager).toMatchObject({ _preserveRecentMessages: 6, _summaryRatio: 0.5 });
  });
});

describe('buildInvocationLimits', () => {
  it('returns undefined when no limits set', () => {
    expect(buildInvocationLimits({})).toBeUndefined();
  });

  it('returns object with only the set limits', () => {
    expect(buildInvocationLimits({ turns: 5, outputTokens: 1000 })).toEqual({ turns: 5, outputTokens: 1000 });
  });
});

describe('buildGraph', () => {
  it('builds a Strands Graph from a valid Manifest', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('b', 1)],
      edges: [{ from: 'a', to: 'b', mapping: {} }],
    });
    const graph = buildGraph(m, buildConfig());
    expect(graph).toBeDefined();
  });

  it('throws NotFoundError for an invalid DAG', () => {
    const m = buildTopManifest({
      nodes: [buildLeafManifest('a'), buildLeafManifest('a', 2)],
      edges: [],
    });
    expect(() => buildGraph(m, buildConfig())).toThrow();
  });
});
