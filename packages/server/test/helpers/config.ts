import type { AppConfig } from '@promptsheon/shared';

/**
 * Builds a valid {@link AppConfig} for tests. Defaults to the
 * credential-free simulator so no test reaches a real provider unless it
 * opts in through `llm` overrides.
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
      defaultProvider: 'simulated',
      defaultModel: 'promptsheon-simulator',
      apiKeyEnvVar: 'PROMPTSHEON_API_KEY',
      maxRetries: 0,
      timeoutMs: 1_000,
      ...llm,
    },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 0, maxConcurrent: 1 },
  };
}
