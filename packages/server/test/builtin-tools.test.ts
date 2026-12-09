import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '../src/application/execution-ports.js';
import { createBuiltinToolAdapters } from '../src/tools/builtin.js';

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
  it('offers dotted catalog tools under model-safe names and keeps catalog names everywhere else', async () => {
    const { ScriptedModel, textTurn, toolUseTurn } = await import('./helpers/scripted-model.js');
    const { buildExecutorHarness, withTool } = await import('./helpers/executor-harness.js');
    const { buildManifest, buildSubCapability } = await import('./helpers/manifest.js');
    const registry = new ToolRegistry();
    for (const tool of createBuiltinToolAdapters()) registry.register(tool);
    const model = new ScriptedModel([toolUseTurn('json_parse', { value: '{"ok":true}' }, 'tu-1'), textTurn('parsed')]);
    const harness = buildExecutorHarness({ modelFactory: () => model });
    const base = withTool(buildSubCapability('n1'), 'json.parse');
    const node = { ...base, manifest: { ...base.manifest, metadata: { ...base.manifest.metadata, allowedTools: ['json.parse'] } } };

    const trace = await harness.executor.execute('hash', buildManifest([node]), {
      executionId: 'e1', inputs: {}, organizationId: 'org-1', toolRegistry: registry, toolAuthorizer: { authorize: (name) => name === 'json.parse' },
    });

    expect(trace.status).toBe('completed');
    expect(model.calls[0]?.toolSpecs.map((spec) => spec.name)).toEqual(['json_parse']);
    expect(JSON.stringify(model.calls[1]?.messages)).toContain('{\\"ok\\":true}');
  });
});
