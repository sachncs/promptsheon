// Proves the approval page diffs a candidate manifest by its values, not by how it was serialised.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { manifestDiff, manifestText } from './manifest-diff.ts';

describe('manifestText', () => {
  it('prints keys sorted at every depth, so key order never shows as a change', () => {
    assert.equal(manifestText('{"b":1,"a":{"d":2,"c":[{"f":1,"e":2}]}}'), manifestText('{"a":{"c":[{"e":2,"f":1}],"d":2},"b":1}'));
  });

  it('keeps text that is not JSON as stored', () => {
    assert.equal(manifestText('not json'), 'not json');
  });
});

describe('manifestDiff', () => {
  it("shows only the changed value against the active release's manifest", () => {
    const active = JSON.stringify({ prompt: { systemPrompt: 'Name the city.' }, model: { modelId: 'claude-haiku-5-5' } });
    const candidate = JSON.stringify({ model: { modelId: 'claude-haiku-5-5' }, prompt: { systemPrompt: 'Name the capital only.' } });
    const hunks = manifestDiff(active, candidate) ?? [];
    const changed = hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== 'context');
    assert.deepEqual(changed.map((line) => [line.kind, line.text.trim()]), [
      ['remove', '"systemPrompt": "Name the city."'],
      ['add', '"systemPrompt": "Name the capital only."'],
    ]);
  });

  it('shows every line as added when no release is active', () => {
    const hunks = manifestDiff(null, '{"a":1}') ?? [];
    assert.ok(hunks.flatMap((hunk) => hunk.lines).every((line) => line.kind === 'add'));
  });
});
