import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { KnowledgeConcept } from '@promptsheon/shared';
import { KnowledgeRepo, KnowledgeRevisionConflictError, toFtsQuery } from '../src/repos/knowledge.js';
import { buildTestDb } from './helpers/db.js';

const ORG = 'org-a';

function concept(overrides: Partial<KnowledgeConcept> & { id: string }): KnowledgeConcept {
  return {
    type: 'Policy',
    title: overrides.id,
    description: '',
    tags: [],
    aliases: [],
    relations: [],
    sources: [],
    verified: [],
    status: 'stable',
    body: '',
    extensions: {},
    ...overrides,
  };
}

describe('KnowledgeRepo', () => {
  let db: Database.Database;
  let repo: KnowledgeRepo;

  beforeEach(() => {
    db = buildTestDb();
    repo = new KnowledgeRepo(db);
  });
  afterEach(() => db.close());

  it('stores every field and bumps the revision and hash on each write', () => {
    const first = repo.save(ORG, concept({
      id: 'policies/refunds',
      title: 'Refund policy',
      aliases: ['money back'],
      relations: [{ type: 'governs', target: 'plans/zephyr' }],
      sources: [{ resource: 'https://docs.example.com/refunds', id: 's1' }],
      generated: { by: 'human:u1', at: '2026-12-01T00:00:00Z' },
      staleAfter: '2027-01-01T00:00:00Z',
      extensions: { owner: 'billing' },
      body: 'Refunds within 17 days.',
    }), { action: 'create', actor: 'human:u1' });
    expect(first).toMatchObject({ revision: 1, aliases: ['money back'], extensions: { owner: 'billing' }, staleAfter: '2027-01-01T00:00:00Z' });
    expect(first.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.createdAt).toMatch(/Z$/);

    const second = repo.save(ORG, { ...first, body: 'Refunds within 30 days.' }, { action: 'update', actor: 'human:u1' });
    expect(second.revision).toBe(2);
    expect(second.contentHash).not.toBe(first.contentHash);
    expect(repo.log(ORG, 10).map((entry) => [entry.action, entry.revision])).toEqual([['update', 2], ['create', 1]]);
  });

  it('rejects a write against a revision that is no longer current', () => {
    repo.save(ORG, concept({ id: 'a' }), { action: 'create', actor: 'human:u1', expectedRevision: 0 });
    expect(() => repo.save(ORG, concept({ id: 'a' }), { action: 'create', actor: 'human:u1', expectedRevision: 0 }))
      .toThrow(KnowledgeRevisionConflictError);
    expect(repo.get(ORG, 'a')?.revision).toBe(1);
    expect(repo.log(ORG, 10)).toHaveLength(1);
  });

  it('keeps search in step with writes and ranks naming above mentioning', () => {
    repo.save(ORG, concept({ id: 'plans/zephyr', title: 'Zephyr plan', body: 'A subscription tier.' }), { action: 'create', actor: 'human:u1' });
    repo.save(ORG, concept({ id: 'faq', title: 'FAQ', body: 'Customers on zephyr ask about invoices.' }), { action: 'create', actor: 'human:u1' });
    expect(repo.search(ORG, 'zephyr', 5).map((match) => match.conceptId)).toEqual(['plans/zephyr', 'faq']);

    const faq = repo.get(ORG, 'faq');
    if (!faq) throw new Error('missing faq');
    repo.save(ORG, { ...faq, body: 'Invoices only.' }, { action: 'update', actor: 'human:u1' });
    expect(repo.search(ORG, 'zephyr', 5).map((match) => match.conceptId)).toEqual(['plans/zephyr']);
    // Prefix matching finds plural and inflected forms.
    expect(repo.search(ORG, 'invoice', 5).map((match) => match.conceptId)).toEqual(['faq']);
  });

  it('still ranks naming above mentioning when most concepts share the term', () => {
    // FTS5 bm25 floors IDF for a term in half or more of the rows, which
    // would score all of these alike and fall back to ID order.
    repo.save(ORG, concept({ id: 'a/mentions', title: 'Shipping tiers', body: 'Claims follow the claims policy.' }), { action: 'create', actor: 'human:u1' });
    repo.save(ORG, concept({ id: 'b/also-mentions', title: 'Express', body: 'See the claims policy for claims.' }), { action: 'create', actor: 'human:u1' });
    repo.save(ORG, concept({ id: 'z/claims', title: 'Claims policy', body: 'File within 9 days.' }), { action: 'create', actor: 'human:u1' });
    const ranked = repo.search(ORG, 'claims', 5);
    expect(ranked[0]?.conceptId).toBe('z/claims');
    expect(ranked.every((match) => match.score > 0)).toBe(true);
  });

  it('ranks independently of other organizations\' knowledge', () => {
    repo.save(ORG, concept({ id: 'policies/refunds', title: 'Refund policy', body: 'Refunds within 17 days.' }), { action: 'create', actor: 'human:u1' });
    const before = repo.search(ORG, 'refund', 5);
    for (let index = 0; index < 20; index += 1) {
      repo.save('org-noise', concept({ id: `noise/n${index}`, title: `Refund note ${index}`, body: 'refund refund' }), { action: 'create', actor: 'human:u1' });
    }
    expect(repo.search(ORG, 'refund', 5)).toEqual(before);
  });

  it('scopes reads and search to the organization', () => {
    repo.save(ORG, concept({ id: 'secret', title: 'Merger plan' }), { action: 'create', actor: 'human:u1' });
    expect(repo.get('org-b', 'secret')).toBeNull();
    expect(repo.search('org-b', 'merger', 5)).toEqual([]);
    expect(repo.list('org-b')).toEqual([]);
  });

  it('never passes user text through as FTS syntax', () => {
    expect(toFtsQuery('refund" OR * NEAR(')).toBe('"refund"* OR "or"* OR "near"*');
    expect(toFtsQuery('  ?? ')).toBeNull();
    repo.save(ORG, concept({ id: 'a', title: 'Refund' }), { action: 'create', actor: 'human:u1' });
    expect(() => repo.search(ORG, 'refund") OR title:*', 5)).not.toThrow();
  });
});
