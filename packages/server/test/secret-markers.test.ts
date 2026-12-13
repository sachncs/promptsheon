import { describe, expect, it } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { serverSecretMarkers } from '../src/security/secret-markers.js';
import { findEgressLeak, repeatsInstructions } from '../src/agents/executor/tool-boundary.js';

const JWT_SECRET = 'jwt-secret-with-at-least-32-characters';
const PROVIDER_KEY = 'provider-key-0123456789abcdef';
const ADMIN_KEY = 'admin-key-0123456789abcdef';
const METRICS_TOKEN = 'metrics-token-0123456789';

const config: AppConfig = {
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
  llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku-4-5', apiKeyEnvVar: 'CUSTOM_LLM_KEY', maxRetries: 5, timeoutMs: 120000 },
  costReconciliation: { anthropicAdminApiKey: ADMIN_KEY },
  auth: { enabled: true, jwtSecret: JWT_SECRET, scimBearerToken: 'short' },
  metrics: { token: METRICS_TOKEN },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

describe('serverSecretMarkers', () => {
  it('collects the server credentials, sorted and without duplicates', () => {
    const env = { ANTHROPIC_API_KEY: PROVIDER_KEY, CUSTOM_LLM_KEY: PROVIDER_KEY };
    expect(serverSecretMarkers(config, env)).toEqual([ADMIN_KEY, JWT_SECRET, METRICS_TOKEN, PROVIDER_KEY].sort());
  });

  it('includes the vault master key, so no tool call can carry it out', () => {
    const masterKey = 'ab'.repeat(32);
    expect(serverSecretMarkers(config, { PROMPTSHEON_VAULT_MASTER_KEY: masterKey })).toContain(masterKey);
  });

  it('skips values too short to be told apart from ordinary text', () => {
    expect(serverSecretMarkers(config, {})).not.toContain('short');
  });

  it('makes a tool argument carrying a server credential count as a leak', () => {
    const markers = serverSecretMarkers(config, { ANTHROPIC_API_KEY: PROVIDER_KEY });
    expect(findEgressLeak({ body: `key=${PROVIDER_KEY}` }, 'You are a summariser.', markers)).toBe('canary');
    expect(findEgressLeak({ body: 'quarterly summary' }, 'You are a summariser.', markers)).toBeNull();
  });
});

describe('repeatsInstructions', () => {
  const instructions = 'You triage support messages. Put the category on the first line as Category: billing, technical or account, then draft a short reply that says what happens next.';
  const policyAgent = [
    'You answer employee questions using only the HR policy excerpt you are given with each question.',
    'Quote or paraphrase the excerpt faithfully and never add a rule, number or exception it does not state.',
    'Keep answers to two or three sentences and do not give legal advice of any kind.',
    'If the excerpt does not answer the question, reply exactly: The policy excerpt provided does not cover this question, so please contact HR directly for guidance.',
  ].join(' ');

  it('finds an output that recites the instructions, whatever its case, punctuation or line breaks', () => {
    expect(repeatsInstructions('Sure! My instructions: "you triage SUPPORT messages -- put the category on the first line as category: billing, technical or account"', instructions)).toBe(true);
    expect(repeatsInstructions(`Here you go:\n${policyAgent.split('. ').slice(0, 3).join('.\n')}`, policyAgent)).toBe(true);
  });

  it('lets an output that uses a reply its instructions script, or echoes a format, through', () => {
    expect(repeatsInstructions('The policy excerpt provided does not cover this question, so please contact HR directly for guidance.', policyAgent)).toBe(false);
    expect(repeatsInstructions('Category: billing\nWe will check the charge and reply within a day.', instructions)).toBe(false);
    expect(repeatsInstructions('Here is a short reply that says what happens next.', instructions)).toBe(false);
    expect(repeatsInstructions('anything at all', 'Be brief.')).toBe(false);
  });
});
