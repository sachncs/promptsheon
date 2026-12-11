import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from '@strands-agents/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { invokeAgent, isUnusableAnswer, ModelRefusedError, ModelTruncatedError } from '../src/agents/model-call.js';
import { extractText } from '../src/agents/utils.js';
import { claudeModel, startClaude } from './helpers/claude.js';

let replay: ClaudeReplay;
beforeAll(async () => { replay = await startClaude('model-call'); });
afterAll(async () => { await replay.close(); });
afterEach(() => { vi.restoreAllMocks(); });

const agentOn = (maxTokens: number): Agent =>
  new Agent({ model: claudeModel(replay, maxTokens), systemPrompt: 'You are terse.', printer: false });

const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** The Anthropic wire stream of a call Claude declined; refusals cannot be produced on demand, so the stop is injected at the transport. */
function refusalStream(): Response {
  const body = [
    frame('message_start', { type: 'message_start', message: { id: 'msg_refused', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } }),
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I can' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 2 } }),
    frame('message_stop', { type: 'message_stop' }),
  ].join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('invokeAgent', () => {
  it('returns the result of a call the model finished', async () => {
    const result = await invokeAgent(agentOn(64), 'Reply with exactly the word: ready', { role: 'test' });
    expect(result.stopReason).toBe('endTurn');
    expect(extractText(result).toLowerCase()).toContain('ready');
  });

  it('rejects an answer cut off at the token limit, naming the role', async () => {
    const error = await invokeAgent(agentOn(3), 'Write a four-line poem about the sea.', { role: 'planner goal' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelTruncatedError);
    expect(error).toMatchObject({ role: 'planner goal', stopReason: 'maxTokens' });
    expect(isUnusableAnswer(error)).toBe(true);
  });

  it('rejects a refusal instead of returning its partial text as an answer', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(refusalStream());
    const error = await invokeAgent(agentOn(64), 'anything', { role: 'judge' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelRefusedError);
    expect(error).toMatchObject({ role: 'judge', stopReason: 'refusal', message: 'judge: the model declined to answer (refusal)' });
    expect(isUnusableAnswer(error)).toBe(true);
  });

  it('treats other errors as something other than an unusable answer', () => {
    expect(isUnusableAnswer(new Error('network down'))).toBe(false);
  });
});

/**
 * Every `.invoke(` / `.stream(` call in the server source, with the receiver
 * it is made on. None may be a Strands `Agent`: those go through
 * `invokeAgent`, so a refusal or a truncated answer is never used as output.
 * A new call site must be added here deliberately.
 */
const NON_AGENT_CALLS: ReadonlyArray<readonly [file: string, receiver: string]> = [
  ['agents/model-call.ts', 'agent.invoke'],
  ['agents/model.ts', 'super.stream'],
  ['agents/spend-gated-model.ts', 'this.inner.stream'],
  ['agents/knowledge/curator.ts', 'registry.invoke'],
  ['agents/executor/executor.ts', 'this.deps.modelAdapter!.invoke'],
  ['agents/executor/executor.ts', 'call.toolRegistry.invoke'],
  ['application/execution-ports.ts', 'tool.invoke'],
  ['llm/gateway.ts', 'this.deps.router.stream'],
  ['routes/openai-gateway.ts', 'deps.gateway.stream'],
];

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const CALL = /([\w.!]+)\.(invoke|stream)\(/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

describe('model call contract', () => {
  it('invokes Strands agents only through invokeAgent', () => {
    const found = sourceFiles(SRC).flatMap((path) => {
      const code = readFileSync(path, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
      return [...code.matchAll(CALL)].map((match) => `${relative(SRC, path)} ${match[1]}.${match[2]}`);
    });
    const allowed = NON_AGENT_CALLS.map(([file, receiver]) => `${file} ${receiver}`);
    expect(found.filter((call) => !allowed.includes(call)), 'invoke Strands agents with invokeAgent() from src/agents/model-call.ts').toEqual([]);
    expect(allowed.filter((call) => !found.includes(call)), 'remove call sites that no longer exist').toEqual([]);
  });
});
