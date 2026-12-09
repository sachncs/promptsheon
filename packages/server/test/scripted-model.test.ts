import { describe, it, expect } from 'vitest';
import { Agent, FunctionTool, MaxTokensError } from '@strands-agents/sdk';
import { z } from 'zod';
import {
  ScriptedModel,
  errorTurn,
  structuredOutputTurn,
  textTurn,
  toolUseTurn,
} from './helpers/scripted-model.js';
import { ScriptedAdapter } from './helpers/scripted-adapter.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';

function buildAgent(model: ScriptedModel, tools: FunctionTool[] = []): Agent {
  return new Agent({ model, tools, printer: false });
}

describe('ScriptedModel with a real Strands Agent', () => {
  it('runs a two-turn tool loop and returns the final text', async () => {
    const received: unknown[] = [];
    const tool = new FunctionTool({
      name: 'lookup',
      description: 'Looks a key up',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      callback: (input) => {
        received.push(input);
        return { value: 42 };
      },
    });
    const model = new ScriptedModel([toolUseTurn('lookup', { key: 'a' }, 't1'), textTurn('the answer is 42')]);

    const result = await buildAgent(model, [tool]).invoke('what is a?');

    expect(received).toEqual([{ key: 'a' }]);
    expect(result.lastMessage.content).toEqual([expect.objectContaining({ text: 'the answer is 42' })]);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]?.toolSpecs.map((spec) => spec.name)).toContain('lookup');
    expect(JSON.stringify(model.calls[1]?.messages)).toContain('42');
    expect(model.remainingTurns).toBe(0);
  });

  it('surfaces a maxTokens stop as the SDK error', async () => {
    const model = new ScriptedModel([{ reasoning: 'thinking', stopReason: 'maxTokens' }]);
    await expect(buildAgent(model).invoke('hi')).rejects.toBeInstanceOf(MaxTokensError);
  });

  it('propagates thrown provider errors', async () => {
    const providerError = Object.assign(new Error('rate limited'), { status: 429 });
    const model = new ScriptedModel([errorTurn(providerError)]);
    await expect(buildAgent(model).invoke('hi')).rejects.toThrow('rate limited');
  });

  it('fails clearly when the script is exhausted', async () => {
    const model = new ScriptedModel([]);
    await expect(buildAgent(model).invoke('hi')).rejects.toThrow('script exhausted');
  });

  it('yields structuredOutput through the structured-output tool', async () => {
    const schema = z.object({ score: z.number() });
    const model = new ScriptedModel([structuredOutputTurn({ score: 0.9 })]);
    const agent = new Agent({ model, printer: false, structuredOutputSchema: schema });

    const result = await agent.invoke('grade');

    expect(result.structuredOutput).toEqual({ score: 0.9 });
  });

  it('aborts a delayed turn when the signal fires', async () => {
    const model = new ScriptedModel([{ text: 'late', delayMs: 5_000 }]);
    const controller = new AbortController();
    const pending = (async () => {
      for await (const event of model.stream([], { cancelSignal: controller.signal })) void event;
    })();
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  });
});

describe('ScriptedAdapter', () => {
  const request = { model: 'm', systemPrompt: '', input: 'hi', maxOutputTokens: 10, temperature: 0, signal: new AbortController().signal };

  it('returns queued responses, throws queued errors and records requests', async () => {
    const adapter = new ScriptedAdapter([{ text: 'one' }, new Error('boom')]);
    expect((await adapter.invoke(request)).text).toBe('one');
    await expect(adapter.invoke(request)).rejects.toThrow('boom');
    await expect(adapter.invoke(request)).rejects.toThrow('script exhausted');
    expect(adapter.requests).toHaveLength(3);
  });
});

describe('fixtures', () => {
  it('builds a migrated database and a simulator manifest', () => {
    const db = buildTestDb();
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'workspaces'").get()).toEqual({ n: 1 });
    db.close();
    const manifest = buildManifest([buildSubCapability('a')]);
    expect(manifest.model.provider).toBe('simulated');
    expect(manifest.nodes[0]?.manifest.model.provider).toBe('simulated');
  });
});
