import type { AppConfig } from '@promptsheon/shared';
import { RECORD_ENV } from '../../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, sharedClaudeUrl } from './claude.js';

/** Replayed answers are instant; a live recording call needs real time. */
const LLM_TIMEOUT_MS = process.env[RECORD_ENV] === '1' ? 60_000 : 1_000;

/**
 * Builds a valid {@link AppConfig} for tests: Claude Haiku, answered by the
 * run-wide replay endpoint from recorded exchanges, so no test reaches the
 * real Claude API.
 */
export function buildTestConfig(llm: Partial<AppConfig['llm']> = {}): AppConfig {
  return {
    server: {
      port: 8080,
      host: '127.0.0.1',
      dbPath: ':memory:',
      casPath: '/tmp/promptsheon-test-cas',
      frontendPath: '',
      corsOrigin: '',
      logLevel: 'silent',
      nodeEnv: 'test',
      fipsMode: false,
    },
    llm: {
      defaultProvider: 'anthropic',
      defaultModel: CLAUDE_MODEL_ID,
      // The anthropic provider's own endpoint, read only when the caller names
      // none: outside Vitest (a child process) there is none to inject.
      baseUrls: llm.baseUrls ?? { anthropic: sharedClaudeUrl() },
      credentials: { anthropicApiKey: 'replayed' },
      apiKeyEnvVar: 'PROMPTSHEON_API_KEY',
      maxRetries: 0,
      timeoutMs: LLM_TIMEOUT_MS,
      ...llm,
    },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 0, maxConcurrent: 1 },
  };
}
