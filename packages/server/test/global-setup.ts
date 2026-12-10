import type { TestProject } from 'vitest/node';
import { startClaudeReplay, type ClaudeReplay } from '../evals/claude-replay.js';
import { SHARED_CLAUDE_CASSETTES } from './helpers/claude-cassettes.js';

let replay: ClaudeReplay | undefined;

/**
 * Starts one Claude replay endpoint for the whole run and routes every
 * Anthropic client in the test workers to it (`ANTHROPIC_BASE_URL`), so no
 * test can reach the real Claude API, with or without a key in the
 * environment.
 */
export async function setup(project: TestProject): Promise<void> {
  replay = await startClaudeReplay(SHARED_CLAUDE_CASSETTES);
  process.env['ANTHROPIC_BASE_URL'] = replay.url;
  project.provide('claudeUrl', replay.url);
}

export async function teardown(): Promise<void> {
  await replay?.close();
}

declare module 'vitest' {
  export interface ProvidedContext {
    claudeUrl: string;
  }
}
