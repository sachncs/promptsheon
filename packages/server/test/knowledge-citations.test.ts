import { describe, expect, it } from 'vitest';
import { answerWithCitations, checkCitations, checkFaithfulness, type CitedClaim } from '../src/agents/knowledge/cited-answer.js';
import type { Retrieval, RetrievedChunk } from '../src/agents/knowledge/retriever.js';
import { JudgeParseError, type StructuredTransport } from '../src/evaluation/judge.js';
import { CostCapExceededError } from '../src/hardening/cost-caps.js';

const sources: RetrievedChunk[] = [
  { citationId: 'policies/returns#0', conceptId: 'policies/returns', ordinal: 0, title: 'Returns policy', heading: 'Window', text: 'Unworn goods may be returned within 30 days\nof delivery with a return authorisation.' },
  { citationId: 'workshop/repairs#1', conceptId: 'workshop/repairs', ordinal: 1, title: 'Workshop repairs', heading: 'Pricing', text: 'Pole repairs cost 15 GBP unless covered by warranty.' },
];
const claim = (text: string, ...citations: Array<[string, string]>): CitedClaim => ({ text, citations: citations.map(([citationId, quote]) => ({ citationId, quote })) });
const genuine = claim('You can return unworn goods within 30 days.', ['policies/returns#0', 'Unworn goods may be returned within 30 days of delivery']);

describe('checking citations', () => {
  it('accepts a quote copied from its source, whatever its line breaks', () => {
    expect(checkCitations([genuine], sources)).toEqual([]);
  });

  it('catches an invented source, words the source does not say, and a claim with no citation', () => {
    expect(checkCitations([
      claim('Returns are free for members.', ['policies/members#0', 'Members return free']),
      claim('You have 60 days.', ['policies/returns#0', 'returned within 60 days']),
      claim('Repairs are quick.'),
      claim('Empty quote.', ['workshop/repairs#1', '   ']),
    ], sources)).toEqual([
      { claim: 0, kind: 'unknown-source', citationId: 'policies/members#0' },
      { claim: 1, kind: 'misquote', citationId: 'policies/returns#0' },
      { claim: 2, kind: 'uncited' },
      { claim: 3, kind: 'misquote', citationId: 'workshop/repairs#1' },
    ]);
  });

  it('has the judge rule on support only for claims whose quotes are genuine, and trusts nothing it could not check', async () => {
    const misleading = claim('Pole repairs are always free.', ['workshop/repairs#1', 'Pole repairs cost 15 GBP unless covered by warranty.']);
    const shown: string[] = [];
    const judge: StructuredTransport = async (_system, payload, schema) => {
      shown.push(payload);
      return schema.parse({ unsupported: [2, 7] });
    };
    const report = await checkFaithfulness([genuine, claim('Invented.', ['made/up#0', 'x']), misleading], sources, judge);
    expect(report).toEqual({ faithful: false, supportChecked: true, problems: [{ claim: 1, kind: 'unknown-source', citationId: 'made/up#0' }, { claim: 2, kind: 'unsupported' }] });
    // The fabricated claim never reached the judge; an index it was not shown is ignored.
    expect(JSON.parse(shown[0]!).claims.map((entry: { index: number }) => entry.index)).toEqual([0, 2]);

    const noVerdict: StructuredTransport = async () => {
      throw new JudgeParseError('no reply matched the schema', '');
    };
    expect(await checkFaithfulness([genuine], sources, noVerdict)).toEqual({ faithful: false, problems: [], supportChecked: false });
    expect(await checkFaithfulness([genuine], sources, undefined)).toEqual({ faithful: false, problems: [], supportChecked: false });
    expect(await checkFaithfulness([genuine], sources, async (_system, _payload, schema) => schema.parse({ unsupported: [] }))).toEqual({ faithful: true, problems: [], supportChecked: true });
    // A refusal by the spend caps is not a missing verdict: it reaches the caller.
    const refused: StructuredTransport = async () => {
      throw new CostCapExceededError('organization daily cap reached');
    };
    await expect(checkFaithfulness([genuine], sources, refused)).rejects.toBeInstanceOf(CostCapExceededError);
  });
});

describe('answering with citations', () => {
  const retrieval: Retrieval = { strategy: 'full', rewrites: [], degraded: [], chunks: sources };

  it('returns the claims with their checked citations, and answers nothing from no sources', async () => {
    const transport: StructuredTransport = async (system, _payload, schema) => schema.parse(system.includes('answer a question')
      ? { claims: [{ text: genuine.text, citations: [{ id: 'policies/returns#0', quote: genuine.citations[0]!.quote }] }, { text: 'Members get 90 days.', citations: [{ id: 'policies/returns#0', quote: 'members get 90 days' }] }], unanswerable: false }
      : { unsupported: [] });
    const answer = await answerWithCitations('how long do I have to return things?', retrieval, transport);
    expect(answer).toMatchObject({ unanswerable: false, faithfulness: { faithful: false, problems: [{ claim: 1, kind: 'misquote' }] } });
    expect(answer.claims[0]).toEqual(genuine);

    const nothing = await answerWithCitations('anything', { ...retrieval, chunks: [] }, async () => {
      throw new Error('must not be called');
    });
    expect(nothing).toMatchObject({ claims: [], unanswerable: true, faithfulness: { faithful: true } });
  });
});
