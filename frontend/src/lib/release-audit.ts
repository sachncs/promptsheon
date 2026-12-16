/**
 * How the release page asks `GET /api/audit` for one release's lifecycle. The
 * server files every release entry (create, sign, approve, canary, rollback)
 * under the resource `release` with the release's id as its resource id, and
 * filters on both exactly, so asking for the id as the resource finds nothing.
 */

/** The `resource` of every audit entry about a release. */
export const RELEASE_AUDIT_RESOURCE = 'release';

/** Query parameters of `GET /api/audit` naming the entries of one release. */
export interface ResourceAuditFilter {
  readonly resource: string;
  readonly resourceId: string;
}

/** The audit filter listing only `releaseId`'s entries. */
export function releaseAuditFilter(releaseId: string): ResourceAuditFilter {
  return { resource: RELEASE_AUDIT_RESOURCE, resourceId: releaseId };
}

/**
 * Root of every audit-log query key: invalidating it refreshes the audit log page and every
 * release's audit tab, as each release transition appends an entry to both.
 */
export const AUDIT_QUERY_ROOT = ['audit'] as const;

/** TanStack Query key of one release's audit tab, under {@link AUDIT_QUERY_ROOT}. */
export function releaseAuditQueryKey(releaseId: string): readonly ['audit', 'release', string] {
  return [...AUDIT_QUERY_ROOT, 'release', releaseId];
}
