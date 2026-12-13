// Mutation testing for the access-control middleware: who may call what. Run with
// `pnpm --filter @promptsheon/server mutation:access`. It is separate from `stryker.config.mjs`
// because every static mutant runs every included test: the access tests (over a thousand route
// calls) would make each static mutant of the cost and policy modules several times slower, and
// the two runs fit their CI job limits only apart.
import base from './stryker.config.mjs';

export default {
  ...base,
  vitest: { ...base.vitest, configFile: 'vitest.mutation-access.config.ts' },
  mutate: [
    // A surviving mutant here is a check no test notices missing.
    'src/middleware/access-gate.ts',
    'src/middleware/effective-role.ts',
    'src/middleware/agent-scope.ts',
    'src/middleware/admin.ts',
    'src/middleware/org-context.ts',
  ],
};
