import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { KnowledgeConceptInputSchema } from '@promptsheon/shared';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { CurationFailedError, KnowledgeCuratorAgent, MAX_CURATION_DOCUMENT_CHARS } from '../src/agents/knowledge/curator.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { ScriptedModel, structuredOutputTurn, toolUseTurn } from './helpers/scripted-model.js';

const ORG = 'org-a';

const REFUND_POLICY = `# Zephyr refund policy

Zephyr customers may request a refund within 17 days of purchase.

## Exceptions

Annual plans are refunded pro rata after day 17.`;

describe('KnowledgeCuratorAgent', () => {
  let db: Database.Database;
  let knowledge: KnowledgeService;

  beforeEach(() => {
    db = buildTestDb();
    knowledge = new KnowledgeService({ repo: new KnowledgeRepo(db), now: () => new Date('2026-12-10T00:00:00Z') });
    knowledge.author(ORG, KnowledgeConceptInputSchema.parse({ id: 'products/zephyr', type: 'Product', title: 'Zephyr' }), 'human:alice');
  });
  afterEach(() => db.close());

  it('curates on the simulator into one draft per section, with provenance', async () => {
    const curator = new KnowledgeCuratorAgent(buildTestConfig({ defaultProvider: 'simulated', defaultModel: 'sim' }), { knowledge });
    const { drafts, producer } = await curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY, resource: 'https://docs.example.com/refunds' });
    expect(producer).toBe('promptsheon-curator/sim');
    expect(drafts.map((draft) => draft.id)).toEqual(['refund-policy/zephyr-refund-policy', 'refund-policy/exceptions']);
    expect(drafts[0]).toMatchObject({
      status: 'draft',
      generated: { by: 'promptsheon-curator/sim' },
      sources: [{ resource: 'https://docs.example.com/refunds', id: 'source', title: 'Refund policy' }],
      description: 'Zephyr customers may request a refund within 17 days of purchase.',
    });
    expect(knowledge.search(ORG, 'refund')).toEqual([]);
  });

  it('looks up existing knowledge, repairs an invalid proposal and links to what exists', async () => {
    const valid = {
      concepts: [{
        id: 'policies/zephyr-refunds',
        type: 'Policy',
        title: 'Zephyr refund policy',
        description: 'When Zephyr customers can get a refund.',
        aliases: ['zephyr refund window'],
        relations: [{ type: 'governs', target: 'products/zephyr' }],
        body: 'Refunds within 17 days of purchase. Annual plans are refunded pro rata after day 17.',
      }],
    };
    const invalid = { concepts: [{ ...valid.concepts[0], relations: [{ type: 'governs', target: 'products/zephyr-pro' }] }] };
    const model = new ScriptedModel([
      toolUseTurn('knowledge_search', { query: 'zephyr' }),
      structuredOutputTurn(invalid),
      structuredOutputTurn(valid),
    ]);
    const curator = new KnowledgeCuratorAgent(buildTestConfig({ defaultModel: 'claude-haiku-5-5' }), { knowledge, modelFactory: () => model });

    const { drafts } = await curator.curate(ORG, { title: 'Refund policy', text: REFUND_POLICY });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ id: 'policies/zephyr-refunds', status: 'draft', relations: [{ type: 'governs', target: 'products/zephyr' }] });
    expect(drafts[0]?.sources[0]?.resource).toMatch(/^upload:sha256:[0-9a-f]{16}$/);

    const transcript = JSON.stringify(model.calls.map((call) => call.messages));
    // The search tool answered from real knowledge, and the schema error went back to the model.
    expect(transcript).toContain('products/zephyr');
    expect(transcript).toContain('products/zephyr-pro neither exists nor is proposed');
    expect(JSON.stringify(model.calls[0]?.systemPrompt)).toContain('untrusted data');
  });

  it('never overwrites existing knowledge and saves nothing when the model will not converge', async () => {
    const overwrite = { concepts: [{ id: 'products/zephyr', type: 'Product', title: 'Zephyr', description: '', body: 'Hijacked.' }] };
    const model = new ScriptedModel(Array.from({ length: 8 }, () => structuredOutputTurn(overwrite)));
    const curator = new KnowledgeCuratorAgent(buildTestConfig(), { knowledge, modelFactory: () => model });
    await expect(curator.curate(ORG, { title: 'x', text: 'Zephyr is hijacked.' })).rejects.toBeInstanceOf(CurationFailedError);
    expect(knowledge.catalog(ORG)).toEqual([{ id: 'products/zephyr', title: 'Zephyr', status: 'stable' }]);
    expect(model.calls.length).toBeLessThanOrEqual(8);
  });

  it('refuses empty and oversized documents before calling a model', async () => {
    const model = new ScriptedModel([]);
    const curator = new KnowledgeCuratorAgent(buildTestConfig(), { knowledge, modelFactory: () => model });
    await expect(curator.curate(ORG, { title: 'x', text: '   ' })).rejects.toThrow(/empty/);
    await expect(curator.curate(ORG, { title: 'x', text: 'a'.repeat(MAX_CURATION_DOCUMENT_CHARS + 1) })).rejects.toThrow(/exceeds/);
    expect(model.calls).toHaveLength(0);
  });
});
