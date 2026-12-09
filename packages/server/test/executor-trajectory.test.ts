import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ScriptedModel, textTurn, toolUseTurn } from './helpers/scripted-model.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { buildExecutorHarness, buildTool, buildToolRegistry, withTool } from './helpers/executor-harness.js';

const NODE_BUILDER = new URL('../src/agents/executor/node-builder.ts', import.meta.url);

describe('node-builder module format', () => {
  it('does not use CommonJS require, which is undefined in the ESM production build', () => {
    expect(readFileSync(NODE_BUILDER, 'utf8')).not.toMatch(/\brequire\s*\(/);
  });
});

describe('ManifestGraphExecutor node construction', () => {
  it.each(['constant', 'linear', 'exponential'] as const)('runs a node configured with %s retry backoff', async (kind) => {
    const { executor } = buildExecutorHarness({ modelFactory: () => new ScriptedModel([textTurn('ok')]) });
    const node = buildSubCapability('n1', { retry: { kind, maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 } });

    const trace = await executor.execute('hash', buildManifest([node]), { executionId: 'e1', inputs: {} });

    expect(trace.error).toBeUndefined();
    expect(trace.nodeResults['n1']?.output).toBe('ok');
  });
});

describe('ManifestGraphExecutor tool loop', () => {
  it('runs a multi-turn model <-> tool loop and returns the final answer', async () => {
    const tool = buildTool('lookup', (input) => ({ found: input['q'] }));
    const { registry, authorizer } = buildToolRegistry([tool]);
    const model = new ScriptedModel([
      toolUseTurn('lookup', { q: 'a' }, 'tu-1'),
      toolUseTurn('lookup', { q: 'b' }, 'tu-2'),
      textTurn('final answer', { inputTokens: 100, outputTokens: 20 }),
    ]);
    const { executor } = buildExecutorHarness({ modelFactory: () => model });
    const manifest = buildManifest([withTool(buildSubCapability('n1'), 'lookup')]);

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', inputs: { q: 'x' }, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: authorizer,
    });

    expect(trace.error).toBeUndefined();
    expect(trace.status).toBe('completed');
    expect(trace.nodeResults['n1']?.output).toBe('final answer');
    expect(tool.calls.map((call) => call.input)).toEqual([{ q: 'a' }, { q: 'b' }]);
    expect(model.calls).toHaveLength(3);
  });

  it('never invokes a tool when no authorizer or organization is available', async () => {
    const tool = buildTool('lookup');
    const { registry } = buildToolRegistry([tool]);
    const model = new ScriptedModel([toolUseTurn('lookup', { q: 'a' }, 'tu-1'), textTurn('done')]);
    const { executor } = buildExecutorHarness({ modelFactory: () => model });
    const manifest = buildManifest([withTool(buildSubCapability('n1'), 'lookup')]);

    await executor.execute('hash', manifest, { executionId: 'e1', inputs: {}, toolRegistry: registry });

    expect(tool.calls).toEqual([]);
    const toolResultMessage = JSON.stringify(model.calls[1]?.messages);
    expect(toolResultMessage).toContain('tool authorization unavailable');
  });
});
