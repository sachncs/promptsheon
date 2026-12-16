import { describe, expect, it, vi } from 'vitest';
import type { Capability, Release, User } from '@promptsheon/shared';
import { AuditEntryLabeler, type AuditLabelSources } from '../src/application/audit-entry-labels.js';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';

function sources(): AuditLabelSources & { lookups: () => number } {
  const users: Record<string, Pick<User, 'name'>> = { 'u-ada': { name: 'Ada' }, 'u-ben': { name: 'Ben' } };
  const releases: Record<string, Pick<Release, 'capabilityId' | 'capabilityVersion' | 'environment'>> = {
    'rel-1': { capabilityId: 'cap-1', capabilityVersion: 2, environment: 'prod' },
  };
  const capabilities: Record<string, Pick<Capability, 'id' | 'name'>> = { 'cap-1': { id: 'cap-1', name: 'City namer' } };
  // Rows exist only in ORG: a lookup from any other organization finds nothing.
  const scoped = <T>(rows: Record<string, T>) => vi.fn((id: string, organizationId: string) => (organizationId === ORG ? rows[id] ?? null : null));
  const findUser = scoped(users);
  const findRelease = scoped(releases);
  const findCapability = scoped(capabilities);
  return {
    users: { findByIdInOrg: findUser },
    releases: { findByIdInOrg: findRelease },
    capabilities: { findByIdInOrg: findCapability },
    lookups: () => findUser.mock.calls.length + findRelease.mock.calls.length + findCapability.mock.calls.length,
  };
}

describe('AuditEntryLabeler', () => {
  it('names a release entry by capability, version and environment, and its actor by name', () => {
    const labeler = new AuditEntryLabeler(sources());
    expect(labeler.labelsFor(ORG, [{ userId: 'u-ada', resourceKind: 'release', resourceId: 'rel-1' }])).toEqual([
      { actorName: 'Ada', resourceLabel: 'City namer v2 · prod', capabilityId: 'cap-1' },
    ]);
  });

  it('names a user resource by the user it is about', () => {
    const labeler = new AuditEntryLabeler(sources());
    expect(labeler.labelsFor(ORG, [{ userId: 'u-ada', resourceKind: 'user', resourceId: 'u-ben' }])).toEqual([
      { actorName: 'Ada', resourceLabel: 'Ben', capabilityId: null },
    ]);
  });

  it('leaves unknown actors and resources of other kinds unnamed rather than guessing', () => {
    const labeler = new AuditEntryLabeler(sources());
    expect(labeler.labelsFor(ORG, [
      { userId: 'api', resourceKind: 'webhook', resourceId: 'wh-1' },
      { userId: 'u-ada', resourceKind: 'release', resourceId: 'rel-gone' },
    ])).toEqual([
      { actorName: null, resourceLabel: null, capabilityId: null },
      { actorName: 'Ada', resourceLabel: null, capabilityId: null },
    ]);
  });

  it("never names another organization's rows", () => {
    const labeler = new AuditEntryLabeler(sources());
    expect(labeler.labelsFor(OTHER_ORG, [{ userId: 'u-ada', resourceKind: 'release', resourceId: 'rel-1' }])).toEqual([
      { actorName: null, resourceLabel: null, capabilityId: null },
    ]);
  });

  it('looks each distinct id up once per page', () => {
    const source = sources();
    const labeler = new AuditEntryLabeler(source);
    const entry = { userId: 'u-ada', resourceKind: 'release', resourceId: 'rel-1' };
    labeler.labelsFor(ORG, [entry, entry, entry]);
    // One user, one release, one capability.
    expect(source.lookups()).toBe(3);
  });
});
