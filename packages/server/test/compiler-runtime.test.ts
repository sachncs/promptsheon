import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { ManifestSchema, type Manifest } from '@promptsheon/shared';
import { COMPILER_CAPABILITY, ReasoningCompiler } from '../src/agents/compiler/compiler.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { UnsupportedProviderError } from '../src/agents/model.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';

const ORG = 'org-1';

function sourceManifest(): Manifest {
  return ManifestSchema.parse({
    id: 'manifest-1',
    version: 1,
    prompt: { systemPrompt: 'Answer the {{question}} in one short sentence.', userTemplate: '{{question}}' },
    model: { provider: 'anthropic', modelId: 'claude-haiku-5-5', temperature: 0, maxTokens: 512 },
    runtime: { timeoutMs: 30_000, nodeTimeoutMs: 10_000, totalTimeoutMs: 300_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.7 },
    nodes: [],
    edges: [],
    metadata: {},
  });
}

describe('reasoning compiler runtime', () => {
  const openDbs: Database.Database[] = [];
  afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

  it('compiles through the configured provider model and books its real cost', async () => {
    const db = buildTestDb();
    openDbs.push(db);
    const ledger = new SqliteCostLedger(db);
    // No injected model: the compiler builds the configured provider's model,
    // here Claude answered from the run-wide recorded exchanges.
    const compiler = new ReasoningCompiler(buildTestConfig(), {
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });
    const manifest = sourceManifest();

    const compiled = await compiler.compile(manifest, {
      capabilityContext: 'a terse question-answering capability',
      constraints: ['preserve output shape'],
      organizationId: ORG,
    });

    expect(compiled.prompt.systemPrompt).toContain('{{question}}');
    expect(compiled.prompt.userTemplate).toBe(manifest.prompt.userTemplate);
    expect({ ...compiled, prompt: manifest.prompt }).toEqual(manifest);
    expect(ledger.todayUsed(ORG, COMPILER_CAPABILITY)).toBeGreaterThan(0);
  });

  it('refuses the retired simulated provider instead of compiling without a model', async () => {
    const compiler = new ReasoningCompiler(buildTestConfig({ defaultProvider: 'simulated', defaultModel: 'promptsheon-simulator' }));

    await expect(compiler.compile(sourceManifest(), { organizationId: ORG })).rejects.toThrow(UnsupportedProviderError);
  });
});
