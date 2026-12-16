// Proves how the datasets page turns what a person typed into a case, and how it shows a stored case.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { caseDraft, expectedView } from './dataset-cases.ts';

describe('caseDraft', () => {
  it('sends a plain-text expected answer as typed, and a JSON one unchanged', () => {
    assert.deepEqual(caseDraft('{"question":"Capital of France?"}', 'Paris', ''), {
      ok: true,
      payload: { inputs: '{"question":"Capital of France?"}', expected: 'Paris' },
    });
    // A JSON string must reach the server quoted: unquoting it here is what stored `Paris` as invalid JSON.
    assert.deepEqual(caseDraft('{"q":1}', ' "Paris" ', ' capital '), {
      ok: true,
      payload: { inputs: '{"q":1}', expected: '"Paris"', description: 'capital' },
    });
    assert.deepEqual(caseDraft('{"q":1}', '{"city":"Paris"}', ''), {
      ok: true,
      payload: { inputs: '{"q":1}', expected: '{"city":"Paris"}' },
    });
  });

  it('refuses inputs that are not a JSON object, and an empty expected answer, naming the field', () => {
    for (const inputs of ['Capital of France?', '["a"]', '"text"', '']) {
      const draft = caseDraft(inputs, 'Paris', '');
      assert.equal(draft.ok, false);
      assert.equal(draft.ok ? null : draft.field, 'inputs');
    }
    const empty = caseDraft('{"q":1}', '   ', '');
    assert.equal(empty.ok ? null : empty.field, 'expected');
  });
});

describe('expectedView', () => {
  it('shows a JSON string or plain text as the answer text, and other JSON as JSON', () => {
    assert.deepEqual(expectedView('"Paris"'), { kind: 'text', text: 'Paris' });
    assert.deepEqual(expectedView('Paris'), { kind: 'text', text: 'Paris' });
    assert.deepEqual(expectedView('{"city":"Paris"}'), { kind: 'json', text: '{"city":"Paris"}' });
  });
});
