// Proves the release page asks the audit log for its release's entries as the server files them.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { releaseAuditFilter } from './release-audit.ts';

describe('releaseAuditFilter', () => {
  it("names the release resource and the release's id, as release entries are filed", () => {
    assert.deepEqual(releaseAuditFilter('rel-42'), { resource: 'release', resourceId: 'rel-42' });
  });
});
