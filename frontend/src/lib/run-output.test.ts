// Proves the trace page can show what a run answered, node by node.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nodeOutputs } from './run-output.ts';

describe('nodeOutputs', () => {
  it("reads each node's output text from a run's recorded results, in order", () => {
    const outputs = JSON.stringify({ classify: { output: 'billing', status: 'done' }, respond: { output: 'Paris', toolCalls: [] } });
    assert.deepEqual(nodeOutputs(outputs), [
      { nodeId: 'classify', output: 'billing' },
      { nodeId: 'respond', output: 'Paris' },
    ]);
  });

  it('reads nothing from outputs that are not node results', () => {
    assert.deepEqual(nodeOutputs('{}'), []);
    assert.deepEqual(nodeOutputs('not json'), []);
    assert.deepEqual(nodeOutputs(JSON.stringify({ respond: 'Paris' })), []);
  });
});
