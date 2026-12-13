// Proves a restored browser session takes its identity from the authenticated credential.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Org, User } from './api.ts';
import { NoActiveOrganizationError, resolveCallerSession, type CallerIdentitySource } from './caller-session.ts';

const stamp = '2026-12-01T00:00:00.000Z';
const memberB: User = { id: 'user-b', email: 'b@example.com', name: 'Bea', role: 'editor', createdAt: stamp, updatedAt: stamp };
const orgA: Org = { id: 'org-a', name: 'Org A', slug: 'org-a', createdAt: stamp, updatedAt: stamp };
const orgB: Org = { id: 'org-b', name: 'Org B', slug: 'org-b', createdAt: stamp, updatedAt: stamp };

function source(orgs: Org[], activeOrgId: string | null): CallerIdentitySource {
  return {
    currentUser: async () => memberB,
    organizations: async () => orgs,
    organization: async (id) => (id === activeOrgId ? orgs.find((org) => org.id === id) ?? null : null),
  };
}

describe('resolveCallerSession', () => {
  it('stores the credential user and the organization the credential is scoped to', async () => {
    const session = await resolveCallerSession(source([orgA, orgB], 'org-b'), 'anthropic');
    assert.equal(session.userId, 'user-b');
    assert.equal(session.userEmail, 'b@example.com');
    assert.equal(session.orgId, 'org-b');
    assert.equal(session.orgName, 'Org B');
    assert.equal(session.provider, 'anthropic');
  });

  it('refuses a credential scoped to no member organization', async () => {
    await assert.rejects(resolveCallerSession(source([orgA], null), null), NoActiveOrganizationError);
  });

  it('passes on a refused credential', async () => {
    const refused = new Error('unauthorized');
    const failing: CallerIdentitySource = { ...source([orgA], 'org-a'), currentUser: async () => { throw refused; } };
    await assert.rejects(resolveCallerSession(failing, null), refused);
  });
});
