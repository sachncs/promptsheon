import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { ToolRegistry } from '../src/application/execution-ports.js';
import { createBuiltinToolAdapters } from '../src/tools/builtin.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildExecutorHarness, withTool } from './helpers/executor-harness.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';

const MAX_TOKENS = 1024;

const context = {
  organizationId: 'org-1',
  executionId: 'execution-1',
  signal: new AbortController().signal,
};

describe('built-in tool adapters', () => {
  it('parses JSON through the registry and authorizer', async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);

    await expect(registry.invoke(
      'json.parse',
      { value: '{"ok":true,"count":2}' },
      context,
      { authorize: (name) => name === 'json.parse' },
    )).resolves.toEqual({ ok: true, count: 2 });
  });

  it('fails closed for invalid JSON and malformed inputs', async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);

    await expect(registry.invoke('json.parse', { value: '{' }, context, { authorize: () => true }))
      .rejects.toThrow('invalid JSON');
    await expect(registry.invoke('json.parse', { value: 12 }, context, { authorize: () => true }))
      .rejects.toThrow('requires a string value');
  });

  it('counts Unicode code points and UTF-8 bytes deterministically', async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);

    await expect(registry.invoke('text.length', { value: 'A🙂' }, context, { authorize: () => true }))
      .resolves.toEqual({ codePoints: 2, utf8Bytes: 5 });
  });

  it('still enforces the authorizer for built-in tools', async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);

    await expect(registry.invoke('text.length', { value: 'safe' }, context, { authorize: () => false }))
      .rejects.toThrow('permission denied');
  });
});

describe('built-in tools inside an agent node', () => {
  let replay: ClaudeReplay;
  beforeEach(async () => {
    replay = await startClaude('builtin-tools');
  });
  afterEach(async () => {
    await replay.close();
  });

  it('offers dotted catalog tools under model-safe names and keeps catalog names everywhere else', async () => {
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID, credentials: { anthropicApiKey: 'replayed' } });
    const harness = buildExecutorHarness({ config, modelFactory: () => claudeModel(replay, MAX_TOKENS) });
    const base = withTool(buildSubCapability('n1'), 'json.parse');
    const node = {
      ...base,
      manifest: {
        ...base.manifest,
        model: { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, temperature: 0, maxTokens: MAX_TOKENS },
        prompt: { ...base.manifest.prompt, systemPrompt: 'Call json_parse exactly once with value set to the text {"ok":true}, then reply with the single word "parsed".' },
        metadata: { ...base.manifest.metadata, allowedTools: ['json.parse'] },
      },
    };

    const trace = await harness.executor.execute('hash', buildManifest([node]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: { authorize: (name) => name === 'json.parse' },
    });

    expect(trace.status).toBe('completed');
    expect(replay.requests[0]?.body.tools?.map((tool) => tool.name)).toEqual(['json_parse']);
    // The catalog tool ran under its catalog name and its result went back to Claude.
    expect(trace.nodeResults['n1']?.toolCalls).toMatchObject([{ tool: 'json.parse', result: { ok: true } }]);
    expect(JSON.stringify(replay.requests[1]?.body.messages)).toContain('{\\"ok\\":true}');
  });
});
