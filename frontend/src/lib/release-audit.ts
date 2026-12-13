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
