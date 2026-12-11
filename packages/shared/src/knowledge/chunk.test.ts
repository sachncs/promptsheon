import { describe, expect, it } from 'vitest';
import { chunkConcept, MAX_CHUNK_CHARS } from './chunk.js';

const concept = (body: string) => ({ title: 'Refunds', description: 'How refunds work.', body });

describe('chunkConcept', () => {
  it('starts a chunk at every heading and records the headings above it', () => {
    const chunks = chunkConcept(concept([
      'Intro paragraph.',
      '',
      '# Eligibility',
      'Within 30 days.',
      '## Exceptions',
      'Perishables are final sale.',
      '# Process',
      'Ask billing.',
    ].join('\n')));
    expect(chunks).toEqual([
      { ordinal: 0, heading: '', text: 'Intro paragraph.' },
      { ordinal: 1, heading: 'Eligibility', text: 'Within 30 days.' },
      { ordinal: 2, heading: 'Eligibility > Exceptions', text: 'Perishables are final sale.' },
      { ordinal: 3, heading: 'Process', text: 'Ask billing.' },
    ]);
  });

  it('packs paragraphs up to the limit without breaking one, and splits only an over-long paragraph at sentences', () => {
    const paragraph = (n: number) => `${'word '.repeat(50).trim()} ${n}.`; // ~260 chars
    const packed = chunkConcept(concept(Array.from({ length: 10 }, (_, i) => paragraph(i)).join('\n\n')));
    expect(packed.length).toBe(3);
    expect(packed.every((chunk) => chunk.text.length <= MAX_CHUNK_CHARS)).toBe(true);
    expect(packed.map((chunk) => chunk.text).join('\n\n')).toBe(Array.from({ length: 10 }, (_, i) => paragraph(i)).join('\n\n'));

    const sentence = 'This sentence is about forty characters. ';
    const long = chunkConcept(concept(sentence.repeat(70).trim()));
    expect(long.length).toBeGreaterThan(1);
    expect(long.every((chunk) => chunk.text.length <= MAX_CHUNK_CHARS && chunk.text.endsWith('.'))).toBe(true);
  });

  it('never splits a code block or reads a heading inside one', () => {
    const code = ['```', '# not a heading', '', 'x = 1', '', '```'].join('\n');
    const chunks = chunkConcept(concept(`Before.\n\n${code}\n\nAfter.`));
    expect(chunks).toEqual([{ ordinal: 0, heading: '', text: `Before.\n\n${code}\n\nAfter.` }]);
  });

  it('gives a concept with no body one chunk of its description, or else its title', () => {
    expect(chunkConcept(concept(''))).toEqual([{ ordinal: 0, heading: '', text: 'How refunds work.' }]);
    expect(chunkConcept({ title: 'Refunds', description: '', body: '  ' })).toEqual([{ ordinal: 0, heading: '', text: 'Refunds' }]);
  });

  it('is deterministic', () => {
    const body = '# A\nOne.\n\n# B\nTwo.';
    expect(chunkConcept(concept(body))).toEqual(chunkConcept(concept(body)));
  });
});
