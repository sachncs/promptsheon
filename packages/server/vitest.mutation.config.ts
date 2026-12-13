import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

/**
 * The test files that exercise the mutated modules in `stryker.config.mjs`.
 * Running the whole suite under Stryker is slow, and its long-lived worker
 * crashes in native modules; a focused set keeps each mutant fast.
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
      'test/alert-evaluator.test.ts',
      'test/application/eval-suite-service-runs.test.ts',
      'test/application/eval-suite-service.test.ts',
      'test/bootstrap-routes.test.ts',
      'test/cost-caps.test.ts',
      'test/cost-gateway-fallback.test.ts',
      'test/cost-spend-gate.test.ts',
      'test/durable-execution-service.test.ts',
      'test/effective-role.test.ts',
      'test/eval-run-lifecycle.test.ts',
      'test/eval-run-resume.test.ts',
      'test/eval-suite-grading.test.ts',
      'test/eval-suite-input.test.ts',
      'test/eval-suite-scope.test.ts',
      'test/executor-tool-loop-spend.test.ts',
      'test/executor-trajectory.test.ts',
      'test/llm-router-pricing.test.ts',
      'test/outbound-url.test.ts',
      'test/playground-route.test.ts',
      'test/policy/regression.test.ts',
      'test/record-completeness.test.ts',
      'test/security/access-matrix.test.ts',
      'test/security/access-middleware.test.ts',
      'test/security/org-context.test.ts',
      'test/suite-pass-rule.test.ts',
      'test/tenancy-identity.test.ts',
      'test/tenancy-svid-revocation.test.ts',
    ],
  },
});
