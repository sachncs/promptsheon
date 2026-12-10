import { fileURLToPath } from 'node:url';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { RECORDED_MODEL_ID, startClaudeReplay, type ClaudeReplay } from '../../evals/claude-replay.js';

/** Library of recorded Claude exchanges shared by the server tests. */
export const CLAUDE_CASSETTES = fileURLToPath(new URL('../claude-cassettes/', import.meta.url));

/** Model every recorded exchange was made with. */
export const CLAUDE_MODEL_ID = RECORDED_MODEL_ID;

/** Starts the replay endpoint over the shared cassette library. */
export function startClaude(): Promise<ClaudeReplay> {
  return startClaudeReplay(CLAUDE_CASSETTES);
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
