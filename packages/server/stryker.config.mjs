// Mutation testing for the modules where a wrongly-kept branch costs money,
// security or tenant isolation. Run with `pnpm --filter @promptsheon/server mutation`; it fails below
// an 85% mutation score, and the Server Tests CI job runs it.
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
  plugins: ['@stryker-mutator/vitest-runner'],
  mutate: [
    'src/hardening/cost-caps.ts',
    'src/agents/executor/spend-guard.ts',
    'src/security/outbound-url.ts',
    'src/application/eval-suite-service.ts',
    'src/application/record-completeness.ts',
    'src/application/alert-evaluator.ts',
    'src/policy/tool-authorizer.ts',
    // Who may call what: a surviving mutant here is a check no test notices missing.
    'src/middleware/access-gate.ts',
    'src/middleware/effective-role.ts',
    'src/middleware/agent-scope.ts',
    'src/middleware/admin.ts',
    'src/middleware/org-context.ts',
  ],
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress'],
  thresholds: { high: 90, low: 85, break: 85 },
  tempDirName: '.stryker-tmp',
  // TypeScript 7 has no JavaScript API, so Stryker's sandbox tsconfig rewrite
  // fails. Mutating in place skips that rewrite; vitest compiles with esbuild
  // and does not read the tsconfig. Stryker restores every file afterwards.
  inPlace: true,
};
