// Proves that a manifest's preview asks for the inputs the manifest declares, starts from an example when there is one,
// and sends what the person typed. Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exampleInputsOf, FREE_TEXT_FIELD, prefilledFields, previewFieldsOf, previewInputsOf } from './preview-inputs.ts';

describe('previewFieldsOf', () => {
  it('asks for one free-text input when the manifest declares none', () => {
    assert.deepEqual(previewFieldsOf({}), [FREE_TEXT_FIELD]);
    assert.deepEqual(previewFieldsOf({ type: 'object' }), [FREE_TEXT_FIELD]);
  });

  it('asks for each property of a JSON Schema, reading structured types as JSON', () => {
    assert.deepEqual(previewFieldsOf({
      type: 'object',
      properties: { ticket: { type: 'string', description: 'The customer message' }, order: { type: 'object' } },
    }), [
      { name: 'ticket', format: '', description: 'The customer message' },
      { name: 'order', format: 'JSON', description: '' },
    ]);
  });

  it('asks for each key of a plain map of input to type', () => {
    assert.deepEqual(previewFieldsOf({ question: 'string', limit: 'integer' }), [
      { name: 'question', format: '', description: '' },
      { name: 'limit', format: 'JSON', description: '' },
    ]);
  });
});

describe('exampleInputsOf', () => {
  it('reads an object, a JSON object string, or plain text', () => {
    assert.deepEqual(exampleInputsOf({ ticket: 'Refund please' }), { ticket: 'Refund please' });
    assert.deepEqual(exampleInputsOf('{"ticket":"Refund please"}'), { ticket: 'Refund please' });
    assert.deepEqual(exampleInputsOf('My order never came'), { input: 'My order never came' });
  });

  it('has no example for nothing, or blank text', () => {
    assert.equal(exampleInputsOf(undefined), null);
    assert.equal(exampleInputsOf('  '), null);
  });
});

describe('prefilledFields', () => {
  it('fills each field from the example, structured values as JSON, and leaves the rest empty', () => {
    const fields = previewFieldsOf({ properties: { ticket: { type: 'string' }, order: { type: 'object' }, tone: { type: 'string' } } });
    assert.deepEqual(prefilledFields(fields, { ticket: 'Late parcel', order: { id: 7 } }), { ticket: 'Late parcel', order: '{\n  "id": 7\n}', tone: '' });
  });

  it('fills the free-text field from an example with one value under another name', () => {
    assert.deepEqual(prefilledFields([FREE_TEXT_FIELD], { new_review: 'Crashes on login' }), { input: 'Crashes on login' });
    assert.deepEqual(prefilledFields([FREE_TEXT_FIELD], { a: '1', b: '2' }), { input: '' });
    assert.deepEqual(prefilledFields([FREE_TEXT_FIELD], null), { input: '' });
  });
});

describe('previewInputsOf', () => {
  it('sends the free text as input, and a structured field as the JSON typed', () => {
    assert.deepEqual(previewInputsOf([FREE_TEXT_FIELD], { input: 'Where is my order?' }), { input: 'Where is my order?' });
    const fields = previewFieldsOf({ properties: { order: { type: 'object' } } });
    assert.deepEqual(previewInputsOf(fields, { order: '{"id": 7}' }), { order: { id: 7 } });
  });
});
