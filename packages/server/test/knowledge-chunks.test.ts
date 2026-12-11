import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { KnowledgeConceptInputSchema, type KnowledgeConceptInput } from '@promptsheon/shared';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { buildTestDb } from './helpers/db.js';

const ORG = 'org-a';
const ALICE = 'human:alice';

function input(fields: Partial<KnowledgeConceptInput> & { id: string; title: string }): KnowledgeConceptInput {
  return KnowledgeConceptInputSchema.parse({ type: 'Policy', ...fields });
}

describe('knowledge chunks', () => {
  let db: Database.Database;
  let repo: KnowledgeRepo;
  let service: KnowledgeService;

  beforeEach(() => {
    db = buildTestDb();
    repo = new KnowledgeRepo(db);
    service = new KnowledgeService({ repo, now: () => new Date('2026-12-12T00:00:00Z') });
  });
  afterEach(() => db.close());

  const refunds = '# Eligibility\nOrders can be returned within 30 days of delivery.\n\n# Exceptions\nPerishable goods are final sale.';

  it('chunks a concept on save and finds the section a query is about', () => {
    service.author(ORG, input({ id: 'policies/refunds', title: 'Refunds', body: refunds }), ALICE);
    expect(repo.chunks.forConcept(ORG, 'policies/refunds').map((chunk) => chunk.heading)).toEqual(['Eligibility', 'Exceptions']);
    const hits = repo.chunks.search(ORG, 'perishable', { mode: 'plain', limit: 5 });
    expect(hits.map((hit) => [hit.conceptId, hit.ordinal, hit.heading])).toEqual([['policies/refunds', 1, 'Exceptions']]);
  });

  it('returns only chunks an agent may read: this organization, not drafts unless asked, never deprecated', () => {
    service.author(ORG, input({ id: 'stable', title: 'Zephyr stable', body: 'zephyr facts' }), ALICE);
    service.author(ORG, input({ id: 'draft', title: 'Zephyr draft', body: 'zephyr rumours' }), ALICE, { asDraft: true });
    const old = service.author(ORG, input({ id: 'old', title: 'Zephyr old', body: 'zephyr history' }), ALICE);
    service.deprecate(ORG, 'old', ALICE, old.revision);
    service.author('org-b', input({ id: 'theirs', title: 'Zephyr theirs', body: 'zephyr secrets' }), ALICE);

    const ids = (includeDrafts: boolean) => repo.chunks.search(ORG, 'zephyr', { mode: 'plain', limit: 10, includeDrafts }).map((hit) => hit.conceptId).sort();
    expect(ids(false)).toEqual(['stable']);
    expect(ids(true)).toEqual(['draft', 'stable']);
  });

  it('ranks with BM25 over this organization alone, favouring the shorter chunk for the same term', () => {
    service.author(ORG, input({ id: 'short', title: 'Alpha', body: 'warranty terms' }), ALICE);
    service.author(ORG, input({ id: 'long', title: 'Beta', body: `warranty ${'filler words about other things '.repeat(20)}` }), ALICE);
    const before = repo.chunks.search(ORG, 'warranty', { mode: 'plain', limit: 5 });
    expect(before.map((hit) => hit.conceptId)).toEqual(['short', 'long']);
    // Another tenant full of the term changes nothing here.
    for (let i = 0; i < 20; i++) service.author('org-b', input({ id: `w${i}`, title: `W${i}`, body: 'warranty warranty' }), ALICE);
    expect(repo.chunks.search(ORG, 'warranty', { mode: 'plain', limit: 5 }).map((hit) => hit.score)).toEqual(before.map((hit) => hit.score));
  });

  it('searches context only in contextual mode, and keeps a context while its chunk is unchanged', () => {
    service.author(ORG, input({ id: 'policies/refunds', title: 'Refunds', body: refunds }), ALICE);
    const [eligibility] = repo.chunks.forConcept(ORG, 'policies/refunds');
    expect(repo.chunks.setContext(ORG, eligibility!, 'Return window for online shop purchases.', 'claude-test')).toBe(true);

    expect(repo.chunks.search(ORG, 'online shop', { mode: 'plain', limit: 5 })).toEqual([]);
    expect(repo.chunks.search(ORG, 'online shop', { mode: 'contextual', limit: 5 }).map((hit) => hit.ordinal)).toEqual([0]);

    // Editing the other section keeps this one's context; editing this one drops it.
    const current = repo.get(ORG, 'policies/refunds')!;
    service.author(ORG, input({ id: 'policies/refunds', title: 'Refunds', body: refunds.replace('final sale', 'non-returnable') }), ALICE, { expectedRevision: current.revision });
    expect(repo.chunks.forConcept(ORG, 'policies/refunds')[0]?.context).toBe('Return window for online shop purchases.');
    const edited = repo.get(ORG, 'policies/refunds')!;
    service.author(ORG, input({ id: 'policies/refunds', title: 'Refunds', body: refunds.replace('30 days', '45 days') }), ALICE, { expectedRevision: edited.revision });
    expect(repo.chunks.forConcept(ORG, 'policies/refunds')[0]?.context).toBeNull();
  });

  it('refuses a context written for a chunk that has since changed', () => {
    service.author(ORG, input({ id: 'p', title: 'P', body: 'first text' }), ALICE);
    const [stale] = repo.chunks.forConcept(ORG, 'p');
    service.author(ORG, input({ id: 'p', title: 'P', body: 'second text' }), ALICE, { expectedRevision: 1 });
    expect(repo.chunks.setContext(ORG, stale!, 'about the first text', 'claude-test')).toBe(false);
    expect(repo.chunks.forConcept(ORG, 'p')[0]?.context).toBeNull();
  });

  it('treats query text as words, never as full-text syntax', () => {
    service.author(ORG, input({ id: 'p', title: 'P', body: 'near the title column' }), ALICE);
    for (const query of ['title : near', 'NEAR(a b)', '"unbalanced', '{text} : x', '*', 'a OR', '^start']) {
      expect(() => repo.chunks.search(ORG, query, { mode: 'contextual', limit: 5 })).not.toThrow();
    }
  });

  it('backfills concepts that have no chunks', () => {
    service.author(ORG, input({ id: 'p', title: 'P', body: 'body text' }), ALICE);
    db.prepare('DELETE FROM knowledge_chunks').run();
    expect(repo.chunks.backfill()).toBe(1);
    expect(repo.chunks.forConcept(ORG, 'p')).toHaveLength(1);
    expect(repo.chunks.backfill()).toBe(0);
  });
});
