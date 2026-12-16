// Proves that a task's inputs carry a JSON-declared channel as the value the person typed, not as a string of JSON.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { taskInputsFromFields } from './task-inputs.ts';

const REVIEW = { review_id: 'r1', platform: 'app_store', rating: 2, body: 'Crashes on login' };
const jsonChannel = { name: 'new_review', format: 'JSON: {review_id: string, platform: "app_store"|"google_play", ...}' };
const textChannel = { name: 'question', format: '' };

describe('taskInputsFromFields', () => {
  it('sends a JSON-declared channel as the JSON value typed, so the agent is not handed JSON inside a string', () => {
    assert.deepEqual(taskInputsFromFields([jsonChannel], { new_review: JSON.stringify(REVIEW, null, 2) }), { new_review: REVIEW });
  });

  it('reads any format that starts with JSON, whatever its case and leading space', () => {
    for (const format of ['JSON', 'json array of ids', '  Json: {a: number}']) {
      assert.deepEqual(taskInputsFromFields([{ name: 'x', format }], { x: '[1, 2]' }), { x: [1, 2] });
    }
  });

  it('sends the text as typed when a JSON-declared channel holds something that is not JSON', () => {
    const prose = 'Love the new dark mode, but the app crashes when I open settings.';
    assert.deepEqual(taskInputsFromFields([jsonChannel], { new_review: prose }), { new_review: prose });
    assert.deepEqual(taskInputsFromFields([jsonChannel], {}), { new_review: '' });
  });

  it('sends every other channel as the text typed, even text that happens to be JSON', () => {
    assert.deepEqual(
      taskInputsFromFields([textChannel, { name: 'count', format: 'a number such as 42' }], { question: '{"a":1}', count: '42' }),
      { question: '{"a":1}', count: '42' },
    );
  });
});
