import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ReasoningCompiler } from '../src/agents/compiler/compiler.js';
import { CompilerOutputError, CompilerUnavailableError } from '../src/agents/compiler/errors.js';
import { registerCompilerRoutes } from '../src/routes/compiler.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { ScriptedModel, errorTurn, textTurn } from './helpers/scripted-model.js';

const SOURCE = 'Answer {{question}} using {{ context }} only.';

function manifest() {
  return buildLeafManifest({ prompt: { systemPrompt: SOURCE, userTemplate: '{{input}}' } });
}

function compilerFor(model: ScriptedModel): ReasoningCompiler {
  return new ReasoningCompiler(buildTestConfig({ defaultProvider: 'openai' }), { modelFactory: () => model });
}

const compiledReply = (systemPrompt: string): string => JSON.stringify({ systemPrompt });

describe('ReasoningCompiler with a real model', () => {
  it('replaces the system prompt, keeps the user template and preserves placeholders', async () => {
    const compiled = 'Step 1: think. Answer {{question}} using {{context}} only. Output plain text.';
    const result = await compilerFor(new ScriptedModel([textTurn(compiledReply(compiled))])).compile(manifest());

    expect(result.prompt.systemPrompt).toBe(compiled);
    expect(result.prompt.userTemplate).toBe('{{input}}');
  });

  it('accepts a reply wrapped in a markdown code fence', async () => {
    const fenced = `\`\`\`json\n${compiledReply('Compiled {{question}} {{context}}')}\n\`\`\``;
    const result = await compilerFor(new ScriptedModel([textTurn(fenced)])).compile(manifest());

    expect(result.prompt.systemPrompt).toBe('Compiled {{question}} {{context}}');
  });

  it('rejects a compiled prompt that dropped a template variable', async () => {
    const model = new ScriptedModel([textTurn(compiledReply('Answer {{question}} only.'))]);

    await expect(compilerFor(model).compile(manifest())).rejects.toThrow(/\{\{context\}\}/);
  });

  it.each([
    ['prose', 'Here is your compiled prompt: be careful.'],
    ['an empty object', '{}'],
    ['an empty systemPrompt', '{"systemPrompt": "  "}'],
    ['unknown keys', '{"systemPrompt": "Answer {{question}} {{context}}", "extra": 1}'],
    ['a non-string systemPrompt', '{"systemPrompt": 7}'],
    ['an oversized systemPrompt', JSON.stringify({ systemPrompt: `{{question}} {{context}} ${'x'.repeat(50_001)}` })],
  ])('throws CompilerOutputError for %s', async (_name, reply) => {
    await expect(compilerFor(new ScriptedModel([textTurn(reply)])).compile(manifest())).rejects.toBeInstanceOf(CompilerOutputError);
  });

  it('treats a reply cut off at max_tokens as unusable output, not an outage', async () => {
    const model = new ScriptedModel([{ reasoning: 'thinking...', stopReason: 'maxTokens' }]);

    await expect(compilerFor(model).compile(manifest())).rejects.toBeInstanceOf(CompilerOutputError);
  });

  it('throws CompilerUnavailableError when the model call fails', async () => {
    const model = new ScriptedModel([errorTurn(new Error('upstream down'))]);

    await expect(compilerFor(model).compile(manifest())).rejects.toBeInstanceOf(CompilerUnavailableError);
  });

  it('does not echo prompts or replies to stdout', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await compilerFor(new ScriptedModel([textTurn(compiledReply('quiet {{question}} {{context}}'))])).compile(manifest());
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('does not carry conversation history between calls', async () => {
    const model = new ScriptedModel([
      textTurn(compiledReply('first {{question}} {{context}}')),
      textTurn(compiledReply('second {{question}} {{context}}')),
    ]);
    const compiler = compilerFor(model);
    await compiler.compile(manifest());
    await compiler.compile(manifest());

    expect(model.calls[1]?.messages).toHaveLength(1);
  });

  it('decompile returns trimmed text, rejects empty replies and dropped placeholders', async () => {
    const compiled = manifest();
    const ok = await compilerFor(new ScriptedModel([textTurn('  Answer {{question}} using {{context}}.  ')])).decompile(compiled);
    expect(ok).toBe('Answer {{question}} using {{context}}.');

    await expect(compilerFor(new ScriptedModel([textTurn('   ')])).decompile(compiled)).rejects.toBeInstanceOf(CompilerOutputError);
    await expect(compilerFor(new ScriptedModel([textTurn('Answer {{question}}')])).decompile(compiled)).rejects.toBeInstanceOf(CompilerOutputError);
  });
});

describe('compiler routes with the real compiler', () => {
  async function post(url: string, model: ScriptedModel) {
    const app = Fastify({ logger: false });
    registerCompilerRoutes(app, compilerFor(model));
    await app.ready();
    const response = await app.inject({ method: 'POST', url, payload: { manifest: manifest() } });
    await app.close();
    return response;
  }

  it('maps unusable output to 422 with the standard error shape', async () => {
    const response = await post('/api/compiler/compile', new ScriptedModel([textTurn('not json')]));

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: { code: 'COMPILER_OUTPUT_INVALID', message: 'compiler reply is not valid JSON' } });
  });

  it('maps an unavailable model to 503 on compile and decompile', async () => {
    for (const url of ['/api/compiler/compile', '/api/compiler/decompile']) {
      const response = await post(url, new ScriptedModel([errorTurn(new Error('down'))]));
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: { code: 'COMPILER_UNAVAILABLE', message: 'Compiler model is unavailable' } });
    }
  });

  it('returns the compiled manifest on success', async () => {
    const response = await post('/api/compiler/compile', new ScriptedModel([textTurn(compiledReply('ok {{question}} {{context}}'))]));

    expect(response.statusCode).toBe(200);
    expect((response.json() as { prompt: { systemPrompt: string } }).prompt.systemPrompt).toBe('ok {{question}} {{context}}');
  });
});
