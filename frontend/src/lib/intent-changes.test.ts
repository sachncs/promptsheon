// Proves that the intent's version history labels example reviews briefly, keeping each example's full text behind a disclosure.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IntentVersionView } from './api';
import { describeSpecChanges, exampleLabel } from './intent-changes.ts';

type Spec = IntentVersionView['spec'];
type Example = Spec['examples'][number];

const REVIEW_JSON = JSON.stringify({ review_id: 'r-1042', platform: 'app_store', rating: 2, body: 'The app crashes every time I open the settings screen after the update.' }, null, 2);

const example = (overrides: Partial<Example> = {}): Example => ({
  id: 'e1', kind: 'typical', input: REVIEW_JSON, expectedOutput: '{"tag":"complaint"}', status: 'proposed', correction: '', ...overrides,
});

const spec = (examples: Example[]): Spec => ({
  schemaVersion: '1.0', goal: 'Tag reviews', users: [], inputs: [], outputs: [], criteria: [], nonGoals: [], constraints: [], requiredData: [],
  permissions: [], assumptions: [], examples, budget: { maxCostUsdPerRun: 0.5 }, autonomy: 'suggest',
});

describe('exampleLabel', () => {
  it('quotes the start of the input on one line, cut at 60 characters', () => {
    const label = exampleLabel(example());
    assert.ok(label.startsWith('{ "review_id": "r-1042", "platform": "app_store",'));
    assert.ok(label.endsWith('…'));
    assert.ok(label.length <= 61);
    assert.equal(exampleLabel(example({ input: 'Short  input\nhere' })), 'Short input here');
  });
});

describe('describeSpecChanges', () => {
  it('labels an accepted example by the start of its input, with the whole example as the detail', () => {
    const [change, ...rest] = describeSpecChanges(spec([example()]), spec([example({ status: 'accepted' })]));
    assert.equal(rest.length, 0);
    assert.equal(change?.summary, `Example accepted: ${exampleLabel(example())}`);
    assert.ok(!change?.summary.includes(REVIEW_JSON));
    assert.ok(change?.detail?.includes(REVIEW_JSON));
    assert.ok(change?.detail?.includes('Review: accepted'));
  });

  it('names rejections, corrections, rewrites, additions and removals, and says nothing of an unchanged example', () => {
    const summaries = (before: Example[], after: Example[]) => describeSpecChanges(spec(before), spec(after)).map((change) => change.summary.split(':')[0]);
    assert.deepEqual(summaries([example()], [example({ status: 'rejected' })]), ['Example rejected']);
    assert.deepEqual(summaries([example()], [example({ status: 'corrected', correction: '{"tag":"praise"}' })]), ['Example corrected']);
    assert.deepEqual(summaries([example()], [example({ expectedOutput: 'other' })]), ['Example changed']);
    assert.deepEqual(summaries([], [example()]), ['Example added']);
    assert.deepEqual(summaries([example()], []), ['Example removed']);
    assert.deepEqual(summaries([example()], [example()]), []);
  });
});
