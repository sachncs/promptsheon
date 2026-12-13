/**
 * The `error` of the 409 refusing a change that would leave an organization with no admin:
 * removing, deactivating or demoting its last one. Shared by every route that changes a member's
 * role or membership (organization members, users, SCIM), so clients see one code.
 */
export const LAST_ADMIN_ERROR = {
  code: 'LAST_ADMIN',
  message: 'This change would leave the organization without an admin; make another member an admin first',
} as const;
