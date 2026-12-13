import type { OrgRole } from '@promptsheon/shared';

/**
 * Looks up a user's current role in an organization, or null when they are
 * not a member of it (never added, removed, or deactivated through SCIM).
 */
export type MemberRoleLookup = (organizationId: string, userId: string) => OrgRole | null;

/**
 * Organization roles from least to most privileged. The order follows the
 * role checks the routes make: every `requireRole` list that admits an editor
 * also admits an approver and an admin, and every list that admits an approver
 * also admits an admin.
 */
const ORG_ROLE_RANK: Readonly<Record<OrgRole, number>> = {
  viewer: 0,
  editor: 1,
  approver: 2,
  admin: 3,
};

/**
 * The highest organization role a credential's own role permits. API keys
 * carry a product role (`admin`, `editor`, `reader`, `system`), memberships an
 * organization role (`admin`, `approver`, `editor`, `viewer`). `reader` is the
 * read-only role and maps to `viewer`; `system` names no organization role,
 * so, like any value not listed, it permits no more than `viewer`. An
 * organization role names itself, so the mapping is idempotent.
 */
const CREDENTIAL_ROLE_CEILING: ReadonlyMap<string, OrgRole> = new Map<string, OrgRole>([
  ['admin', 'admin'],
  ['approver', 'approver'],
  ['editor', 'editor'],
  ['viewer', 'viewer'],
  ['reader', 'viewer'],
]);

/** The highest organization role `credentialRole` permits; an unknown role permits only `viewer`. */
export function credentialRoleCeiling(credentialRole: string): OrgRole {
  return CREDENTIAL_ROLE_CEILING.get(credentialRole) ?? 'viewer';
}

/**
 * The role a request is authorized with: the less privileged of what its
 * credential permits and the caller's current membership role. A key minted
 * while its holder was an admin therefore stops granting admin the moment the
 * membership is demoted, and a reader key held by an admin grants only reads.
 */
export function effectiveOrgRole(credentialRole: string, memberRole: OrgRole): OrgRole {
  const ceiling = credentialRoleCeiling(credentialRole);
  return ORG_ROLE_RANK[ceiling] <= ORG_ROLE_RANK[memberRole] ? ceiling : memberRole;
}
