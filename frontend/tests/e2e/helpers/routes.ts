/**
 * A syntactically valid capability id that names no capability, so the
 * capability-scoped routes render their not-found and empty states.
 */
export const TEST_CAPABILITY_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Every route the browser suite renders with a signed-in admin. The route
 * smoke tier proves each mounts without a console error or an API 5xx, and
 * the accessibility tier scans each for WCAG 2.2 A/AA violations, so a route
 * added here is covered by both.
 */
export const TIER_ONE_ROUTES: readonly string[] = [
  '/',
  '/onboarding',
  '/docs',
  '/docs/quickstart',
  '/app',
  '/app/compiler',
  '/app/capabilities',
  '/app/editor',
  '/app/executions/test-id',
  '/app/manifests/test-id',
  '/app/operations',
  '/app/schedules',
  '/app/feature-flags',
  '/app/users',
  '/app/webhooks',
  '/app/settings',
  '/app/settings/signing-keys',
  '/app/settings/retention',
  '/app/approvals',
  '/app/approvals/test-id',
  '/app/alerts/active',
  '/app/alerts/rules',
  '/app/inbox',
  '/app/intents',
  '/app/red-team',
  '/app/autonomy',
  '/app/permissions',
  '/app/projects',
  '/app/audit',
  '/app/audit/reports',
  `/app/capabilities/${TEST_CAPABILITY_ID}/self-evolve`,
  `/app/capabilities/${TEST_CAPABILITY_ID}/datasets`,
  `/app/capabilities/${TEST_CAPABILITY_ID}/preconditions`,
  '/app/repos',
  '/app/repos/test-id',
  '/app/merge-requests',
  '/app/search',
  '/app/workspaces',
  '/app/goals',
  '/app/goals/test-hash',
  '/app/eval',
  '/app/eval/suites',
  '/app/diff',
  '/app/admin/cost',
  '/app/admin/security',
  '/app/vault',
  '/app/api-keys',
  '/app/releases',
  '/app/releases/test-id',
  '/app/projects/test-id/capabilities',
];
