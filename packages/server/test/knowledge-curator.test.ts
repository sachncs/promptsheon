import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppendEvidenceInput } from '../src/repos/evidence.js';
import type Database from 'better-sqlite3';
import { KnowledgeConceptInputSchema } from '@promptsheon/shared';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { CURATOR_CAPABILITY, KnowledgeCuratorAgent, MAX_CURATION_DOCUMENT_CHARS } from '../src/agents/knowledge/curator.js';
import { UnsupportedProviderError } from '../src/agents/model.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { RecordingEvidence, productionToolPolicy } from './helpers/executor-harness.js';

const ORG = 'org-a';
/** Room for a handful of structured concepts after brief thinking. */
const CURATOR_MAX_TOKENS = 4096;
/** Too small for Claude to finish any proposal. */
const TRUNCATED_MAX_TOKENS = 16;
const claudeConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

const REFUND_POLICY = `# Zephyr refund policy

Zephyr customers may request a refund within 17 days of purchase.

## Exceptions

Annual plans are refunded pro rata after day 17.`;

describe('KnowledgeCuratorAgent', () => {
  let db: Database.Database;
  let knowledge: KnowledgeService;
  let replay: ClaudeReplay;

  /** Everything Claude was sent during the test. */
  const transcript = (): string => JSON.stringify(replay.requests.map((request) => request.body.messages));

  beforeEach(async () => {
    replay = await startClaude('knowledge-curator');
    db = buildTestDb();
    knowledge = new KnowledgeService({ repo: new KnowledgeRepo(db), now: () => new Date('2026-12-10T00:00:00Z') });
    knowledge.author(ORG, KnowledgeConceptInputSchema.parse({ id: 'products/zephyr', type: 'Product', title: 'Zephyr' }), 'human:alice');
  });
  afterEach(async () => {
    db.close();
    await replay.close();
  });

  it('curates through the configured provider model into drafts with provenance, billed through the spend gate', async () => {
    const ledger = new SqliteCostLedger(db);
    // No injected model: the curator builds the configured provider's model,
    // here Claude answered from the run-wide recorded exchanges.
    const curator = new KnowledgeCuratorAgent(buildTestConfig(), { toolPolicy: productionToolPolicy(),
      knowledge,
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });

    const { drafts, producer } = await curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY, resource: 'https://docs.example.com/refunds' });

    expect(producer).toBe(`promptsheon-curator/${CLAUDE_MODEL_ID}`);
    expect(drafts.length).toBeGreaterThan(0);
    for (const draft of drafts) {
      expect(draft).toMatchObject({
        status: 'draft',
        generated: { by: producer },
        sources: [{ resource: 'https://docs.example.com/refunds', id: 'source', title: 'Refund policy' }],
      });
    }
    // Drafts await review: agents searching knowledge do not see them.
    expect(knowledge.search(ORG, 'refund')).toEqual([]);
    expect(ledger.todayUsed(ORG, CURATOR_CAPABILITY)).toBeGreaterThan(0);
  });

  it('saves nothing when a proposal contains a server secret, and records the leak without the secret', async () => {
    const evidence = new RecordingEvidence();
    const spend = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) });
    const curator = new KnowledgeCuratorAgent(buildTestConfig(), { toolPolicy: productionToolPolicy(), knowledge, evidence, spend, secretMarkers: ['17 days'] });

    await expect(curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY, resource: 'https://docs.example.com/refunds' }))
      .rejects.toThrow('a proposal contains a server secret; nothing was saved');

    expect(knowledge.catalog(ORG)).toEqual([{ id: 'products/zephyr', title: 'Zephyr', status: 'stable' }]);
    expect(evidence.payloads('secret.leaked')).toEqual([{ where: 'knowledge-draft', proposalIndex: expect.any(Number) }]);
    expect(JSON.stringify(evidence.payloads('secret.leaked'))).not.toContain('17 days');
  });

  it('refuses the retired simulated provider instead of curating without a model', async () => {
    const curator = new KnowledgeCuratorAgent(buildTestConfig({ defaultProvider: 'simulated', defaultModel: 'promptsheon-simulator' }), { knowledge });

    await expect(curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY })).rejects.toThrow(UnsupportedProviderError);
    expect(knowledge.catalog(ORG).map((entry) => entry.id)).toEqual(['products/zephyr']);
  });

  it('looks up existing knowledge, repairs an invalid proposal and links to what exists', async () => {
    // Drafts from an earlier curation await review. Agents cannot see drafts,
    // so Claude proposes one of these IDs, is told it exists, and repairs.
    const pending = ['policies/refunds', 'policies/refund-policy', 'policies/zephyr-refund', 'policies/zephyr-refunds', 'policies/zephyr-refund-policy'];
    knowledge.proposeDrafts(ORG, pending.map((id) => KnowledgeConceptInputSchema.parse({ id, type: 'Policy', title: `Pending ${id}` })), 'promptsheon-curator/earlier', []);
    const evidence: AppendEvidenceInput[] = [];
    const curator = new KnowledgeCuratorAgent(claudeConfig, { toolPolicy: productionToolPolicy(),
      knowledge,
      modelFactory: () => claudeModel(replay, CURATOR_MAX_TOKENS),
      evidence: { record: (input) => { evidence.push(input); } },
    });

    const { drafts } = await curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY });
    // Every knowledge lookup went through the tool registry and was recorded, as hashes only.
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.every((event) => event.organizationId === ORG)).toBe(true);
    // Each call was decided by the tool policy, and recorded, before it ran.
    const types = evidence.map((event) => event.eventType);
    expect(types.filter((type) => type === 'permission.decided')).toHaveLength(types.filter((type) => type === 'tool.called').length);
    expect(types[0]).toBe('permission.decided');
    expect(evidence.filter((event) => event.eventType === 'permission.decided').map((event) => event.payload))
      .toContainEqual({ toolName: 'knowledge.search', allowed: true, policies: ['agent-calls-declared-tool'] });
    expect(evidence.map((event) => event.payload)).toContainEqual(expect.objectContaining({ name: 'knowledge.search', success: true, inputHash: expect.any(String), outputHash: expect.any(String) }));
    expect(JSON.stringify(evidence)).not.toContain('zephyr');
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts.every((draft) => draft.status === 'draft')).toBe(true);
    expect(drafts.map((draft) => draft.id).filter((id) => id === 'products/zephyr' || pending.includes(id))).toEqual([]);
    expect(drafts.flatMap((draft) => draft.relations.map((relation) => relation.target))).toContain('products/zephyr');
    expect(drafts[0]?.sources[0]?.resource).toMatch(/^upload:sha256:[0-9a-f]{16}$/);

    // The search tool answered from real knowledge, and the schema error went back to Claude.
    expect(transcript()).toContain('products/zephyr');
    expect(transcript()).toContain('already exists; relate to it instead of proposing it');
    expect(JSON.stringify(replay.requests[0]?.body.system)).toContain('untrusted data');
  });

  it('never overwrites existing knowledge', async () => {
    const curator = new KnowledgeCuratorAgent(claudeConfig, { toolPolicy: productionToolPolicy(), knowledge, modelFactory: () => claudeModel(replay, CURATOR_MAX_TOKENS) });
    const { drafts } = await curator.curate(ORG, { title: 'x', text: 'Zephyr is hijacked.' });
    expect(drafts.map((draft) => draft.id)).not.toContain('products/zephyr');
    expect(knowledge.catalog(ORG)).toContainEqual({ id: 'products/zephyr', title: 'Zephyr', status: 'stable' });
  });

  it('saves nothing when Claude cannot finish a proposal', async () => {
    // Too small an output budget for any proposal: every answer is cut off.
    const curator = new KnowledgeCuratorAgent(claudeConfig, { toolPolicy: productionToolPolicy(), knowledge, modelFactory: () => claudeModel(replay, TRUNCATED_MAX_TOKENS) });
    await expect(curator.curate(ORG, { title: 'x', text: 'Zephyr is hijacked.' })).rejects.toThrow();
    expect(knowledge.catalog(ORG)).toEqual([{ id: 'products/zephyr', title: 'Zephyr', status: 'stable' }]);
    expect(replay.requests.length).toBeLessThanOrEqual(8);
  });

  it('refuses empty and oversized documents before calling a model', async () => {
    const curator = new KnowledgeCuratorAgent(claudeConfig, { toolPolicy: productionToolPolicy(), knowledge, modelFactory: () => claudeModel(replay, CURATOR_MAX_TOKENS) });
    await expect(curator.curate(ORG, { title: 'x', text: '   ' })).rejects.toThrow(/empty/);
    await expect(curator.curate(ORG, { title: 'x', text: 'a'.repeat(MAX_CURATION_DOCUMENT_CHARS + 1) })).rejects.toThrow(/exceeds/);
    expect(replay.requests).toHaveLength(0);
  });
});
