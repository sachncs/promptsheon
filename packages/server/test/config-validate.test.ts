import { describe, it, expect } from 'vitest';
import { platformOperatorWarning, validateConfig, validateEndpointUrl, validateProviderEnvironment } from '../src/config/validate.js';
import { loadConfig } from '../src/config/env.js';
import { resolveScimBearerToken } from '../src/routes/index.js';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, type AppConfig } from '@promptsheon/shared';

const baseConfig: AppConfig = {
  server: {
    port: 8080,
    host: '127.0.0.1',
    dbPath: 'test.db',
    casPath: '.test-cas',
    frontendPath: './frontend/dist',
    corsOrigin: '',
    logLevel: 'info',
    nodeEnv: 'test',
    fipsMode: false,
  },
  llm: {
    defaultProvider: 'openai',
    defaultModel: 'gpt-4',
    apiKeyEnvVar: 'OPENAI_API_KEY',
    maxRetries: 5,
    timeoutMs: 120000,
  },
  auth: { enabled: false, jwtSecret: '' },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

describe('validateConfig (issue #47 — boot-time validation gate)', () => {
  it('passes when auth is disabled and the port is in range', () => {
    expect(() => validateConfig(baseConfig)).not.toThrow();
  });

  it('accepts absolute precondition programs and rejects a relative or unnormalized one, naming the variable', () => {
    expect(() => validateConfig({ ...baseConfig, preconditions: { executables: ['/usr/bin/pg_isready'] } })).not.toThrow();
    for (const path of ['pg_isready', './bin/check', '/usr/bin/../bin/true']) {
      expect(() => validateConfig({ ...baseConfig, preconditions: { executables: [path] } })).toThrow(/PROMPTSHEON_PRECONDITION_EXECUTABLES/);
    }
  });

  it('reads the precondition programs from a comma-separated PROMPTSHEON_PRECONDITION_EXECUTABLES, none by default', () => {
    const previous = process.env['PROMPTSHEON_PRECONDITION_EXECUTABLES'];
    try {
      delete process.env['PROMPTSHEON_PRECONDITION_EXECUTABLES'];
      expect(loadConfig().preconditions).toEqual({ executables: [] });
      process.env['PROMPTSHEON_PRECONDITION_EXECUTABLES'] = ' /usr/bin/pg_isready, ,/usr/bin/true ';
      expect(loadConfig().preconditions).toEqual({ executables: ['/usr/bin/pg_isready', '/usr/bin/true'] });
    } finally {
      if (previous === undefined) delete process.env['PROMPTSHEON_PRECONDITION_EXECUTABLES'];
      else process.env['PROMPTSHEON_PRECONDITION_EXECUTABLES'] = previous;
    }
  });

  it('passes when auth is enabled and jwtSecret is set', () => {
    const config: AppConfig = {
      ...baseConfig,
      auth: { enabled: true, jwtSecret: 'a-real-secret-with-at-least-32-characters' },
    };
    expect(() => validateConfig(config)).not.toThrow();
  });

  it('throws when auth is enabled and jwtSecret is empty', () => {
    const config: AppConfig = {
      ...baseConfig,
      auth: { enabled: true, jwtSecret: '' },
    };
    expect(() => validateConfig(config)).toThrow(/PROMPTSHEON_JWT_SECRET/);
  });

  it('requires an explicit SCIM token when SCIM is configured with auth enabled, outside production too', () => {
    const jwtSecret = 'a-real-secret-with-at-least-32-characters';
    for (const nodeEnv of ['development', 'test']) {
      const server = { ...baseConfig.server, nodeEnv };
      for (const scimBearerToken of [undefined, '']) {
        expect(() => validateConfig({
          ...baseConfig,
          server,
          auth: { enabled: true, jwtSecret, scimOrganizationId: 'org-scim', ...(scimBearerToken === undefined ? {} : { scimBearerToken }) },
        })).toThrow(/PROMPTSHEON_SCIM_TOKEN is required/);
      }
      expect(() => validateConfig({
        ...baseConfig,
        server,
        auth: { enabled: true, jwtSecret, scimOrganizationId: 'org-scim', scimBearerToken: 'an-explicit-scim-token-of-32-chars' },
      })).not.toThrow();
      // Without SCIM configured, or with authentication off, no token is needed.
      expect(() => validateConfig({ ...baseConfig, server, auth: { enabled: true, jwtSecret } })).not.toThrow();
      expect(() => validateConfig({ ...baseConfig, server, auth: { enabled: false, jwtSecret: '', scimOrganizationId: 'org-scim' } })).not.toThrow();
    }
  });

  it('rejects a SCIM token shorter than 32 characters whenever one is set', () => {
    const jwtSecret = 'a-real-secret-with-at-least-32-characters';
    for (const auth of [
      { enabled: true, jwtSecret, scimOrganizationId: 'org-scim' },
      { enabled: false, jwtSecret: '' },
    ]) {
      expect(() => validateConfig({ ...baseConfig, auth: { ...auth, scimBearerToken: 'x'.repeat(31) } }))
        .toThrow('PROMPTSHEON_SCIM_TOKEN must be at least 32 characters');
      expect(() => validateConfig({ ...baseConfig, auth: { ...auth, scimBearerToken: 'x'.repeat(32) } })).not.toThrow();
    }
  });

  it('rejects event-stream caps that are not positive integers or that exceed the process-wide cap', () => {
    for (const sseMaxConnectionsPerPrincipal of [0, -1, 1.5]) {
      expect(() => validateConfig({ ...baseConfig, server: { ...baseConfig.server, sseMaxConnectionsPerPrincipal } }))
        .toThrow(/PROMPTSHEON_SSE_MAX_CONNECTIONS_PER_PRINCIPAL/);
    }
    expect(() => validateConfig({ ...baseConfig, server: { ...baseConfig.server, sseMaxConnections: 0 } }))
      .toThrow(/PROMPTSHEON_SSE_MAX_CONNECTIONS must/);
    expect(() => validateConfig({ ...baseConfig, server: { ...baseConfig.server, sseMaxConnectionsPerPrincipal: 20, sseMaxConnections: 10 } }))
      .toThrow(/must not exceed/);
    expect(() => validateConfig({ ...baseConfig, server: { ...baseConfig.server, sseMaxConnectionsPerPrincipal: 4, sseMaxConnections: 10 } }))
      .not.toThrow();
  });

  it('rejects weak authentication secrets', () => {
    expect(() => validateConfig({
      ...baseConfig,
      auth: { enabled: true, jwtSecret: 'short-secret' },
    })).toThrow(/at least 32 characters/);
  });

  it('throws when port is below 1', () => {
    const config: AppConfig = {
      ...baseConfig,
      server: { ...baseConfig.server, port: 0 },
    };
    expect(() => validateConfig(config)).toThrow(/PROMPTSHEON_PORT/);
  });

  it('throws when port is above 65535', () => {
    const config: AppConfig = {
      ...baseConfig,
      server: { ...baseConfig.server, port: 70000 },
    };
    expect(() => validateConfig(config)).toThrow(/PROMPTSHEON_PORT/);
  });

  it('refuses to boot production with authentication disabled', () => {
    const config: AppConfig = {
      ...baseConfig,
      server: { ...baseConfig.server, nodeEnv: 'production' },
    };
    expect(() => validateConfig(config)).toThrow(/PROMPTSHEON_AUTH/);
  });

  it('requires an explicit production CORS origin', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, nodeEnv: 'production', corsOrigin: '*' },
      auth: { enabled: true, jwtSecret: 'a-real-secret-with-at-least-32-characters' },
    })).toThrow(/PROMPTSHEON_CORS_ORIGIN/);
  });

  it('rejects E2E session issuance in production', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, nodeEnv: 'production', corsOrigin: 'https://console.example.com', e2eSessionEnabled: true },
      auth: { enabled: true, jwtSecret: 'a-real-secret-with-at-least-32-characters' },
    })).toThrow(/PROMPTSHEON_E2E/);
  });

  it('rejects private-network evaluation in production', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, nodeEnv: 'production', corsOrigin: 'https://console.example.com', allowPrivateNetworks: true },
      auth: { enabled: true, jwtSecret: 'a-real-secret-with-at-least-32-characters' },
    })).toThrow(/PROMPTSHEON_ALLOW_PRIVATE_NETWORKS/);
  });

  it('requires a positive request rate limit', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, rateLimitMax: 0 },
    })).toThrow(/PROMPTSHEON_RATE_LIMIT_MAX/);
  });

  it('rejects invalid runtime environment and log level values', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, nodeEnv: 'staging' },
    })).toThrow(/PROMPTSHEON_NODE_ENV/);
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, logLevel: 'verbose' },
    })).toThrow(/PROMPTSHEON_LOG_LEVEL/);
  });

  it('rejects malformed CORS origins and LLM base URLs', () => {
    expect(() => validateConfig({
      ...baseConfig,
      server: { ...baseConfig.server, corsOrigin: 'not-an-origin' },
    })).toThrow(/PROMPTSHEON_CORS_ORIGIN/);
    expect(() => validateConfig({
      ...baseConfig,
      llm: { ...baseConfig.llm, baseUrls: { custom: 'ftp://llm.internal' } },
    })).toThrow(/llm.baseUrls.custom/);
  });

  it('rejects a non-boolean allowUnpricedModels', () => {
    expect(() => validateConfig({
      ...baseConfig,
      llm: { ...baseConfig.llm, allowUnpricedModels: 'yes' as unknown as boolean },
    })).toThrow(/PROMPTSHEON_ALLOW_UNPRICED_MODELS/);
  });

  it('accepts an odd judge vote count and rejects an even, zero or excessive one', () => {
    expect(() => validateConfig({ ...baseConfig, llm: { ...baseConfig.llm, judgeVotes: 3 } })).not.toThrow();
    for (const judgeVotes of [0, 2, 11, 1.5]) {
      expect(() => validateConfig({ ...baseConfig, llm: { ...baseConfig.llm, judgeVotes } })).toThrow(/PROMPTSHEON_JUDGE_VOTES/);
    }
  });

  it('rejects invalid LLM retry and timeout settings', () => {
    expect(() => validateConfig({
      ...baseConfig,
      llm: { ...baseConfig.llm, maxRetries: -1 },
    })).toThrow(/PROMPTSHEON_LLM_MAX_RETRIES/);
    expect(() => validateConfig({
      ...baseConfig,
      llm: { ...baseConfig.llm, timeoutMs: 0 },
    })).toThrow(/PROMPTSHEON_LLM_TIMEOUT_MS/);
    expect(() => validateConfig({
      ...baseConfig,
      selfEvolve: { ...baseConfig.selfEvolve, maxConcurrent: 0 },
    })).toThrow(/PROMPTSHEON_SELF_EVOLVE_MAX_CONCURRENT/);
    for (const cycleBudgetUsd of [0, -1, Number.NaN]) {
      expect(() => validateConfig({
        ...baseConfig,
        selfEvolve: { ...baseConfig.selfEvolve, cycleBudgetUsd },
      })).toThrow(/PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD/);
    }
  });
});

describe('resolveScimBearerToken', () => {
  it('uses an explicitly configured token', () => {
    expect(resolveScimBearerToken('production', true, 'configured-token')).toBe('configured-token');
  });

  it('keeps a local development fallback only while authentication is off', () => {
    expect(resolveScimBearerToken('development', false, undefined)).toBe('dev-scim-token');
  });

  it('never falls back to the guessable token with authentication on, in any environment', () => {
    for (const environment of ['development', 'test']) {
      expect(resolveScimBearerToken(environment, true, undefined)).toBeUndefined();
      expect(resolveScimBearerToken(environment, true, '')).toBeUndefined();
    }
  });

  it('fails closed in production when the token is missing', () => {
    expect(() => resolveScimBearerToken('production', true, undefined)).toThrow('PROMPTSHEON_SCIM_TOKEN is required in production');
  });
});

describe('loadConfig environment parsing', () => {
  function withEnvironment(key: string, value: string, assertion: () => void): void {
    const previous = process.env[key];
    process.env[key] = value;
    try {
      assertion();
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }

  it('fails fast on malformed numeric environment values', () => {
    withEnvironment('PROMPTSHEON_PORT', 'not-a-port', () => {
      expect(() => loadConfig()).toThrow(/PROMPTSHEON_PORT must be an integer/);
    });
  });

  it('reads the retired simulated provider and its model as unconfigured, starting on the defaults', () => {
    withEnvironment('PROMPTSHEON_LLM_PROVIDER', 'simulated', () => {
      withEnvironment('PROMPTSHEON_LLM_MODEL', 'promptsheon-simulator', () => {
        expect(loadConfig().llm).toMatchObject({ defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: DEFAULT_LLM_MODEL });
      });
      withEnvironment('PROMPTSHEON_LLM_MODEL', 'gpt-5', () => {
        expect(loadConfig().llm).toMatchObject({ defaultProvider: DEFAULT_LLM_PROVIDER, defaultModel: DEFAULT_LLM_MODEL });
      });
    });
    withEnvironment('PROMPTSHEON_LLM_PROVIDER', 'openai', () => {
      withEnvironment('PROMPTSHEON_LLM_MODEL', 'gpt-5', () => {
        expect(loadConfig().llm).toMatchObject({ defaultProvider: 'openai', defaultModel: 'gpt-5' });
      });
    });
  });

  it('fails fast on malformed boolean environment values', () => {
    withEnvironment('PROMPTSHEON_AUTH', 'sometimes', () => {
      expect(() => loadConfig()).toThrow(/PROMPTSHEON_AUTH must be a boolean/);
    });
  });

  it('reads PROMPTSHEON_ALLOW_UNPRICED_MODELS, defaulting to refusing unpriced models', () => {
    expect(loadConfig().llm.allowUnpricedModels).toBe(false);
    withEnvironment('PROMPTSHEON_ALLOW_UNPRICED_MODELS', 'true', () => {
      expect(loadConfig().llm.allowUnpricedModels).toBe(true);
    });
    withEnvironment('PROMPTSHEON_ALLOW_UNPRICED_MODELS', 'maybe', () => {
      expect(() => loadConfig()).toThrow(/PROMPTSHEON_ALLOW_UNPRICED_MODELS must be a boolean/);
    });
  });

  it('derives the development CORS origin from the frontend port', () => {
    const previousOrigin = process.env['PROMPTSHEON_CORS_ORIGIN'];
    const previousFrontendPort = process.env['PROMPTSHEON_FRONTEND_PORT'];
    delete process.env['PROMPTSHEON_CORS_ORIGIN'];
    process.env['PROMPTSHEON_FRONTEND_PORT'] = '3300';
    try {
      expect(loadConfig().server.corsOrigin).toBe('http://localhost:3300');
    } finally {
      if (previousOrigin === undefined) delete process.env['PROMPTSHEON_CORS_ORIGIN'];
      else process.env['PROMPTSHEON_CORS_ORIGIN'] = previousOrigin;
      if (previousFrontendPort === undefined) delete process.env['PROMPTSHEON_FRONTEND_PORT'];
      else process.env['PROMPTSHEON_FRONTEND_PORT'] = previousFrontendPort;
    }
  });
});

describe('validateEndpointUrl', () => {
  const production = { production: true, carriesCredential: true };

  it('accepts https anywhere, and http to this host or for an endpoint that receives no credential', () => {
    expect(validateEndpointUrl('X', 'https://llm.example.com/v1', production).hostname).toBe('llm.example.com');
    for (const local of ['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000']) {
      expect(() => validateEndpointUrl('X', local, production)).not.toThrow();
    }
    expect(() => validateEndpointUrl('X', 'http://otel-collector:4318', { production: true, carriesCredential: false })).not.toThrow();
    expect(() => validateEndpointUrl('X', 'http://llm.internal', { production: false, carriesCredential: true })).not.toThrow();
  });

  it('refuses cleartext to a remote endpoint that receives a credential in production', () => {
    expect(() => validateEndpointUrl('LLM_BASE_URL', 'http://llm.internal/v1', production)).toThrow('LLM_BASE_URL must use https in production');
  });

  it('refuses embedded credentials and non-HTTP schemes without echoing the URL', () => {
    const withPassword = 'https://admin:hunter2-secret@llm.example.com';
    for (const raw of [withPassword, 'https://admin@llm.example.com', 'ftp://llm.example.com', 'file:///etc/passwd', 'not a url']) {
      let message = '';
      try {
        validateEndpointUrl('X', raw, { production: false, carriesCredential: false });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/^X must/);
      expect(message).not.toContain('hunter2');
    }
  });

  it('is applied to the LLM base URL and the OTLP endpoint at boot', () => {
    const productionConfig: AppConfig = { ...baseConfig, server: { ...baseConfig.server, nodeEnv: 'production', corsOrigin: 'https://app.example.com' }, auth: { enabled: true, jwtSecret: 'j'.repeat(32) } };
    expect(() => validateConfig({ ...productionConfig, llm: { ...baseConfig.llm, baseUrls: { openai: 'http://llm.internal' } } })).toThrow('llm.baseUrls.openai must use https in production');
    expect(() => validateConfig({ ...baseConfig, server: { ...baseConfig.server, otelEndpoint: 'https://u:p@collector' } })).toThrow('PROMPTSHEON_OTEL_ENDPOINT must not embed');
    expect(() => validateConfig({ ...productionConfig, server: { ...productionConfig.server, otelEndpoint: 'http://otel-collector:4318' } })).not.toThrow();
  });
});

describe('validateProviderEnvironment', () => {
  it('checks each provider endpoint variable under its own name', () => {
    expect(() => validateProviderEnvironment({ ANTHROPIC_BASE_URL: 'http://gateway.internal' }, true)).toThrow('ANTHROPIC_BASE_URL must use https in production');
    expect(() => validateProviderEnvironment({ OPENAI_BASE_URL: 'https://k:secret@gateway' }, false)).toThrow('OPENAI_BASE_URL must not embed');
    expect(() => validateProviderEnvironment({ LLM_BASE_URL: 'https://gateway.example.com', ANTHROPIC_BASE_URL: 'http://localhost:4000', OPENAI_BASE_URL: '' }, true)).not.toThrow();
  });
});

describe('platformOperatorWarning', () => {
  const secret = 'a-real-secret-with-at-least-32-characters';

  it('warns once, naming PROMPTSHEON_OPERATOR_ORG_ID, when auth is on and no operator organization is set', () => {
    const warning = platformOperatorWarning({ ...baseConfig, auth: { enabled: true, jwtSecret: secret } });
    expect(warning).toContain('PROMPTSHEON_OPERATOR_ORG_ID');
    expect(warning).toContain('organization that onboarded the install operate the platform');
  });

  it('says nothing when an operator organization is set, or when auth is off', () => {
    expect(platformOperatorWarning({ ...baseConfig, auth: { enabled: true, jwtSecret: secret, operatorOrganizationId: 'org-ops' } })).toBeUndefined();
    expect(platformOperatorWarning(baseConfig)).toBeUndefined();
  });
});
