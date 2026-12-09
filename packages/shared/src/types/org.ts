/** An organization, the tenant boundary for data. */
export interface Org {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
}

/** A team within an organization. */
export interface Team {
  id: string;
  orgId: string;
  name: string;
  createdAt: string;
}

/** A member's role in an organization. */
export type OrgRole = 'admin' | 'approver' | 'editor' | 'viewer';

/** A user's membership and role in an organization. */
export interface OrgMember {
  orgId: string;
  userId: string;
  role: OrgRole;
  joinedAt: string;
}

/** A user's membership in a team. */
export interface TeamMember {
  teamId: string;
  userId: string;
  joinedAt: string;
}