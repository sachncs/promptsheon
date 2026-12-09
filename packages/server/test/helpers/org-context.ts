import type { OrgRole } from '@promptsheon/shared';
import type { OrgContext } from '../../src/middleware/org-context.js';

/**
 * Builds the {@link OrgContext} the org-context middleware attaches for an
 * authenticated member. Route tests install it from a `preHandler` hook in
 * place of the full auth chain. The default `viewer` role carries no
 * privileges, matching how the routes treat a request without a role.
 */
export function testOrgContext(orgId: string, role: OrgRole = 'viewer', userId = 'u-test'): OrgContext {
  return { userId, orgId, role };
}
