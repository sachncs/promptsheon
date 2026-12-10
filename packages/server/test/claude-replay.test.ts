import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '@strands-agents/sdk';
import { RECORD_ENV, requestKey, type ClaudeReplay } from '../evals/claude-replay.js';
import { claudeModel, sharedClaudeUrl, startClaude } from './helpers/claude.js';

describe('Claude replay endpoint', () => {
  let replay: ClaudeReplay;

  beforeEach(async () => {
    replay = await startClaude('claude-replay');
  });

  afterEach(async () => {
    await replay.close();
  });

  it('routes every Anthropic client in the run to the replay endpoint', () => {
    expect(process.env['ANTHROPIC_BASE_URL']).toBe(sharedClaudeUrl());
    expect(sharedClaudeUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('answers the real Strands Anthropic model from a recorded exchange', async () => {
    const agent = new Agent({ model: claudeModel(replay, 32), printer: false, systemPrompt: 'Answer with one word.' });
    const result = await agent.invoke('What is the opposite of cold?');
    expect(result.toString().toLowerCase()).toContain('hot');
    expect(replay.requests).toHaveLength(1);
    expect(replay.requests[0]?.body.model).toBe('claude-haiku-5-5');
  });

  // Recording would fetch the answer this test proves is never invented.
  it.skipIf(process.env[RECORD_ENV] === '1')('fails a request that was never recorded instead of inventing an answer', async () => {
    const agent = new Agent({ model: claudeModel(replay, 32), printer: false });
    await expect(agent.invoke(`never recorded ${'x'.repeat(8)}`)).rejects.toThrow(/no recorded Claude exchange/);
  });

  it('surfaces an injected overload through the SDK error path', async () => {
    replay.injectFault({ status: 529 });
    const agent = new Agent({ model: claudeModel(replay, 32), printer: false, systemPrompt: 'Answer with one word.' });
    await expect(agent.invoke('What is the opposite of cold?')).rejects.toThrow(/overloaded|529/i);
  });

  it('keys a request by content, not field order, and ignores metadata', () => {
    const a = requestKey({ model: 'm', messages: [], max_tokens: 1, metadata: { user_id: 'u1' } });
    const b = requestKey({ max_tokens: 1, messages: [], model: 'm' });
    expect(a).toBe(b);
    expect(requestKey({ model: 'm', messages: [], max_tokens: 2 })).not.toBe(a);
  });
});
