import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

/**
 * The test files that exercise the access-control middleware mutated by
 * `stryker.access.config.mjs`: the route-by-role matrix, the middleware's own
 * branch tests and the identity and agent-credential journeys through it.
 */
// Spread rather than mergeConfig: mergeConfig would append to the base `include`.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: [
      'test/admin-gating.test.ts',
      'test/agent-delegation.test.ts',
      'test/agent-security.test.ts',
      'test/bootstrap-routes.test.ts',
      'test/effective-role.test.ts',
      'test/security/access-matrix.test.ts',
      'test/security/access-middleware.test.ts',
      'test/security/org-context.test.ts',
      'test/tenancy-identity.test.ts',
      'test/tenancy-svid-revocation.test.ts',
    ],
  },
});
