// Proves the release page asks the audit log for its release's entries as the server files them.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_QUERY_ROOT, releaseAuditFilter, releaseAuditQueryKey } from './release-audit.ts';

describe('releaseAuditFilter', () => {
  it("names the release resource and the release's id, as release entries are filed", () => {
    assert.deepEqual(releaseAuditFilter('rel-42'), { resource: 'release', resourceId: 'rel-42' });
  });
});

describe('releaseAuditQueryKey', () => {
  it('sits under the audit root, so invalidating the root after a transition refreshes the tab', () => {
    const key = releaseAuditQueryKey('rel-42');
    assert.deepEqual(key.slice(0, AUDIT_QUERY_ROOT.length), [...AUDIT_QUERY_ROOT]);
    assert.equal(key.at(-1), 'rel-42');
  });
});
