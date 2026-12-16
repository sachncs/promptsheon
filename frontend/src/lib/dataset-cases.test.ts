// Proves how the datasets page turns what a person typed into a case, and how it shows a stored case.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { caseDraft, datasetPageHref, expectedView, inputsTemplate } from './dataset-cases.ts';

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

describe('inputsTemplate', () => {
  const manifest = (inputsSchema: unknown) => JSON.stringify({ name: 'agent', context: { inputsSchema, outputsSchema: {}, requiredContextVars: [] } });

  it('lists the fields of the input schema, each blank for its type', () => {
    const schema = { type: 'object', properties: { input: { type: 'string' }, limit: { type: 'integer' }, strict: { type: 'boolean' }, tags: { type: 'array' } } };
    assert.deepEqual(inputsTemplate(manifest(schema), '{"other":"x"}'), {
      source: 'schema',
      text: JSON.stringify({ input: '', limit: 0, strict: false, tags: [] }, null, 2),
    });
  });

  it("falls back to the fields of the latest run's inputs when the schema names none", () => {
    assert.deepEqual(inputsTemplate(manifest({}), '{"input":"What is the capital of France?","n":3}'), {
      source: 'run',
      text: JSON.stringify({ input: '', n: 0 }, null, 2),
    });
  });

  it('is empty when neither says what the agent reads, or both are unreadable', () => {
    assert.deepEqual(inputsTemplate(manifest({}), '{}'), { text: '', source: 'none' });
    assert.deepEqual(inputsTemplate('not json', 'not json'), { text: '', source: 'none' });
    assert.deepEqual(inputsTemplate(undefined, undefined), { text: '', source: 'none' });
  });
});

describe('datasetPageHref', () => {
  it('opens the capability\'s Datasets page on the dataset, escaping both ids', () => {
    assert.equal(datasetPageHref('cap-1', 'ds-1'), '/app/capabilities/cap-1/datasets?dataset=ds-1');
    assert.equal(datasetPageHref('a/b', 'c&d'), '/app/capabilities/a%2Fb/datasets?dataset=c%26d');
  });
});
