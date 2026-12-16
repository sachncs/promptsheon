// Proves the console reads the eval suite the server answers `POST /api/eval-suites` with.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCreatedEvalSuite } from './eval-suite-schema.ts';

const suite = {
  id: 's1', capabilityId: 'c1', repositoryId: null, name: 'Capitals', description: null, currentVersion: 1,
  passThreshold: 0.92, borderlineBand: 0.05, createdBy: 'u1', createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z',
};

describe('parseCreatedEvalSuite', () => {
  it('reads the suite out of the { suite, version } the server answers with', () => {
    assert.deepEqual(parseCreatedEvalSuite({ suite, version: { id: 'v1', version: 1 } }), suite);
  });

  it('refuses an answer without a valid suite', () => {
    assert.equal(parseCreatedEvalSuite({ version: {} }), null);
    assert.equal(parseCreatedEvalSuite({ suite: { ...suite, name: 3 } }), null);
  });
});
