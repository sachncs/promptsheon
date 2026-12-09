import { describe, expect, it } from 'vitest';
import {
  conceptIdFromPath,
  isStale,
  isValidConceptId,
  linkedConceptIds,
  parseConceptFile,
  readBundle,
  renderBundle,
  serializeConcept,
  trustTier,
  type KnowledgeConcept,
} from './okf.js';
import { checkOntology, normaliseTerm, relationClosure } from './ontology.js';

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

describe('concept identity', () => {
  it('derives IDs from bundle paths and resolves relative links', () => {
    expect(conceptIdFromPath('/policies/refunds.md')).toBe('policies/refunds');
    expect(conceptIdFromPath('../plans/zephyr.md', 'policies/refunds')).toBe('plans/zephyr');
    expect(conceptIdFromPath('./window.md#days', 'policies/refunds')).toBe('policies/window');
  });

  it('rejects URLs, escapes from the bundle and reserved names', () => {
    expect(conceptIdFromPath('https://example.com/a.md')).toBeNull();
    expect(conceptIdFromPath('../../x.md', 'a')).toBeNull();
    expect(isValidConceptId('policies/index')).toBe(false);
    expect(isValidConceptId('Policies/Refunds')).toBe(false);
  });
});

describe('parseConceptFile', () => {
  it('reads every modelled family and keeps unknown keys', () => {
    const result = parseConceptFile('policies/refunds.md', [
      '---',
      'type: Policy',
      'title: Refund policy',
      'description: When customers get money back.',
      'aliases: [refunds, money back]',
      'relations:',
      '  - { type: governs, target: /plans/zephyr.md }',
      'sources:',
      '  - { resource: "https://docs.example.com/refunds", id: src1, last_modified: 2026-11-01T00:00:00Z }',
      'generated: { by: promptsheon-curator/claude-haiku-5-5, at: 2026-12-01T10:00:00Z }',
      'verified: { by: "human:alice", at: 2026-12-02T10:00:00Z }',
      'status: stable',
      'stale_after: 2027-06-01T00:00:00Z',
      'owner_team: billing',
      '---',
      '',
      'Refunds are allowed within the window for [Zephyr](/plans/zephyr.md).',
    ].join('\n'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues).toEqual([]);
    expect(result.concept).toMatchObject({
      id: 'policies/refunds',
      type: 'Policy',
      aliases: ['refunds', 'money back'],
      relations: [{ type: 'governs', target: 'plans/zephyr' }],
      sources: [{ resource: 'https://docs.example.com/refunds', id: 'src1' }],
      generated: { by: 'promptsheon-curator/claude-haiku-5-5' },
      // A bare `verified` mapping is a one-element list (OKF §11).
      verified: [{ by: 'human:alice' }],
      extensions: { owner_team: 'billing' },
    });
    expect(result.concept.staleAfter).toMatch(/^2027-06-01T00:00:00(\.000)?Z$/);
    expect(result.concept.body).toContain('[Zephyr]');
  });

  it('accepts a concept with only a type, deriving its title', () => {
    const result = parseConceptFile('/plans/zephyr-pro.md', '---\ntype: Plan\n---\n');
    expect(result.ok && result.concept.title).toBe('Zephyr pro');
    expect(result.ok && result.concept.status).toBe('stable');
  });

  it('errors on a missing frontmatter or type', () => {
    expect(parseConceptFile('a.md', 'no frontmatter').ok).toBe(false);
    expect(parseConceptFile('a.md', '---\ntitle: x\n---\n').ok).toBe(false);
  });

  it('drops malformed optional fields with a warning instead of trusting them', () => {
    const result = parseConceptFile('a.md', '---\ntype: X\nverified: { by: "not an actor" }\nstatus: retired\nrelations: [{ type: owns, target: /b.md }]\n---\n');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.concept.verified).toEqual([]);
    expect(result.concept.status).toBe('stable');
    expect(result.concept.relations).toEqual([]);
    expect(result.issues.map((issue) => issue.severity)).toEqual(['warning', 'warning', 'warning']);
  });

  it('falls back to the v0.1 timestamp key for generation time', () => {
    const result = parseConceptFile('a.md', '---\ntype: X\ntimestamp: 2026-05-01T00:00:00Z\n---\n');
    expect(result.ok && result.concept.generated?.at).toMatch(/^2026-05-01T00:00:00/);
  });
});

describe('trust and freshness', () => {
  it('derives tiers from verification actors', () => {
    expect(trustTier([])).toBe('unverified');
    expect(trustTier([{ by: 'process:ci' }])).toBe('machine-confirmed');
    expect(trustTier([{ by: 'process:ci' }, { by: 'human:bob' }])).toBe('human-reviewed');
  });

  it('is stale from the stale_after instant on', () => {
    const at = '2026-12-10T00:00:00Z';
    expect(isStale(at, new Date('2026-12-09T23:59:59Z'))).toBe(false);
    expect(isStale(at, new Date(at))).toBe(true);
    expect(isStale(undefined, new Date())).toBe(false);
  });
});

describe('bundles', () => {
  const concepts = [
    concept({ id: 'policies/refunds', title: 'Refund policy', description: 'Money back rules', relations: [{ type: 'governs', target: 'plans/zephyr' }], body: 'See [Zephyr](/plans/zephyr.md).' }),
    concept({ id: 'plans/zephyr', title: 'Zephyr plan', status: 'draft', generated: { by: 'promptsheon-curator/test', at: '2026-12-01T00:00:00Z' } }),
  ];

  it('round-trips concepts through serialisation byte for byte', () => {
    for (const original of concepts) {
      const text = serializeConcept(original);
      const parsed = parseConceptFile(`${original.id}.md`, text);
      expect(parsed.ok && serializeConcept(parsed.concept)).toBe(text);
    }
  });

  it('renders a conformant bundle with indexes and a dated log', () => {
    const files = renderBundle(concepts, [{ at: '2026-12-02T09:00:00Z', message: '**Update** refunds' }]);
    expect(files.map((file) => file.path)).toEqual([
      'index.md', 'log.md', 'plans/index.md', 'plans/zephyr.md', 'policies/index.md', 'policies/refunds.md',
    ]);
    const check = readBundle(files);
    expect(check.issues).toEqual([]);
    expect(check.conformant).toBe(true);
    expect(check.concepts.map((c) => c.id).sort()).toEqual(['plans/zephyr', 'policies/refunds']);
  });

  it('flags non-conformant index and log files and duplicate IDs', () => {
    const check = readBundle([
      { path: 'sub/index.md', content: '---\nokf_version: "0.2"\n---\n# Sub\n' },
      { path: 'log.md', content: '# Log\n\n## Dec 2\n\n* x\n' },
      { path: 'a.md', content: '---\ntype: X\n---\n' },
      { path: 'a.md', content: '---\ntype: Y\n---\n' },
    ]);
    expect(check.conformant).toBe(false);
    expect(check.issues.filter((issue) => issue.severity === 'error')).toHaveLength(3);
  });

  it('extracts linked concept IDs from bodies', () => {
    expect(linkedConceptIds('[a](./b.md) and [web](https://x.y) and [c](/c/d.md "t")', 'x/y')).toEqual(['x/b', 'c/d']);
  });
});

describe('ontology', () => {
  it('rejects hierarchy cycles and ambiguous terms', () => {
    const issues = checkOntology([
      concept({ id: 'a', title: 'Refund', relations: [{ type: 'is_a', target: 'b' }] }),
      concept({ id: 'b', title: 'Payment', relations: [{ type: 'is_a', target: 'a' }] }),
      concept({ id: 'c', title: 'Chargeback', aliases: ['refund'] }),
    ]);
    const errors = issues.filter((issue) => issue.severity === 'error').map((issue) => issue.message);
    expect(errors).toContain('is_a cycle: a -> b -> a');
    expect(errors.some((message) => message.includes('term "refund"'))).toBe(true);
  });

  it('warns on dangling targets and superseding a live concept', () => {
    const issues = checkOntology([
      concept({ id: 'new', relations: [{ type: 'supersedes', target: 'old' }, { type: 'governs', target: 'missing' }] }),
      concept({ id: 'old' }),
    ]);
    expect(issues.map((issue) => issue.severity)).toEqual(['warning', 'warning']);
  });

  it('walks relation closures nearest first and terminates on cycles', () => {
    const graph = [
      concept({ id: 'pro', relations: [{ type: 'is_a', target: 'plan' }] }),
      concept({ id: 'plan', relations: [{ type: 'is_a', target: 'product' }] }),
      concept({ id: 'product', relations: [{ type: 'is_a', target: 'pro' }] }),
    ];
    expect(relationClosure(graph, 'pro', 'is_a')).toEqual(['plan', 'product']);
  });

  it('normalises terms for matching', () => {
    expect(normaliseTerm('  Money_Back-Guarantee ')).toBe('money back guarantee');
  });
});
