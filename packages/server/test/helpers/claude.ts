import { join } from 'node:path';
import { inject } from 'vitest';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { RECORDED_MODEL_ID, startClaudeReplay, type ClaudeReplay } from '../../evals/claude-replay.js';
import { CLAUDE_CASSETTES } from './claude-cassettes.js';

/** Model every recorded exchange was made with. */
export const CLAUDE_MODEL_ID = RECORDED_MODEL_ID;

/** Base URL of the run-wide replay endpoint started by `test/global-setup.ts`. */
export function sharedClaudeUrl(): string {
  return inject('claudeUrl');
}

/**
 * Starts a private replay endpoint over the cassettes of one suite, for tests
 * that inject transport faults or assert on the exact requests sent.
 */
export function startClaude(suite: string): Promise<ClaudeReplay> {
  return startClaudeReplay(join(CLAUDE_CASSETTES, suite));
}

/**
 * The production Strands Anthropic model, pointed at the replay endpoint.
 * SDK retries are off so a test sees each injected fault exactly once.
 */
export function claudeModel(replay: ClaudeReplay, maxTokens = 1024): AnthropicModel {
  return new AnthropicModel({
    modelId: CLAUDE_MODEL_ID,
    maxTokens,
    apiKey: 'replayed',
    clientConfig: { baseURL: replay.url, maxRetries: 0 },
  });
}
