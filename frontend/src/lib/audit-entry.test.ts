// Proves audit entries read in words and link to what they record.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditActionLabel, auditActorLabel, auditCapabilityHref, auditEntryNote, auditResourceHref, auditResourceLabel } from './audit-entry.ts';

describe('auditActionLabel', () => {
  it('reads an action code as words', () => {
    assert.equal(auditActionLabel('release.rolled_back'), 'Release rolled back');
    assert.equal(auditActionLabel('vault.secret-set'), 'Vault secret set');
  });

  it('names a release vote by its decision', () => {
    assert.equal(auditActionLabel('release.vote.approve'), 'Voted to approve');
    assert.equal(auditActionLabel('release.vote.reject'), 'Voted to reject');
    assert.equal(auditActionLabel('release.rollback'), 'Release rolled back');
  });
});

describe('auditResourceLabel', () => {
  it("uses the server's name for the resource, and a kind with a short id without one", () => {
    assert.equal(auditResourceLabel({ resourceKind: 'release', resourceId: 'd82370b3-8ed1-4c', resourceLabel: 'City namer v2 · production' }), 'City namer v2 · production');
    assert.equal(auditResourceLabel({ resourceKind: 'webhook', resourceId: 'd82370b3-8ed1-4c', resourceLabel: null }), 'webhook d82370b3…');
  });
});

describe('auditActorLabel', () => {
  it('names the actor, calls automation System, and shortens an unknown id', () => {
    assert.equal(auditActorLabel({ userId: 'u-1', actorName: 'Ada' }), 'Ada');
    assert.equal(auditActorLabel({ userId: 'api' }), 'System');
    assert.equal(auditActorLabel({ userId: '01671381-9a57-4f', actorName: null }), '01671381…');
  });
});

describe('auditResourceHref', () => {
  it("links a release entry to the release's page and a user entry to the users list", () => {
    assert.equal(auditResourceHref({ resourceKind: 'release', resourceId: 'rel-1' }), '/app/releases/rel-1');
    assert.equal(auditResourceHref({ resourceKind: 'user', resourceId: 'u-1' }), '/app/users');
  });

  it('links nothing for a kind the console has no page for', () => {
    assert.equal(auditResourceHref({ resourceKind: 'platform', resourceId: 'x' }), null);
  });
});

describe('auditCapabilityHref', () => {
  it("links a release entry to its capability, but not a capability entry to itself", () => {
    assert.equal(auditCapabilityHref({ resourceKind: 'release', capabilityId: 'cap-1' }), '/app/capabilities/cap-1');
    assert.equal(auditCapabilityHref({ resourceKind: 'capability', capabilityId: 'cap-1' }), null);
    assert.equal(auditCapabilityHref({ resourceKind: 'release', capabilityId: null }), null);
  });
});

describe('auditEntryNote', () => {
  it("reads a rollback's reason or a vote's comment from the details", () => {
    assert.equal(auditEntryNote(JSON.stringify({ from: 'a', to: 'b', reason: 'error rate doubled' })), 'error rate doubled');
    assert.equal(auditEntryNote(JSON.stringify({ decision: 'approve', comment: ' lgtm ' })), 'lgtm');
  });

  it('has none for empty, blank, withheld or malformed details', () => {
    assert.equal(auditEntryNote(''), null);
    assert.equal(auditEntryNote(JSON.stringify({ comment: '' })), null);
    assert.equal(auditEntryNote('not json'), null);
    assert.equal(auditEntryNote('[]'), null);
  });
});
