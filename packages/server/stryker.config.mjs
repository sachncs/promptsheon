// Mutation testing for the modules where a wrongly-kept branch costs money or
// security. Run with `pnpm --filter @promptsheon/server mutation`; it fails below
// an 85% mutation score, and the Mutation Testing CI job runs it. The access-control
// middleware has its own run, `stryker.access.config.mjs`.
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
