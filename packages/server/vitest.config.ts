import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Keep concurrent SSR transforms bounded on small CI runners.
    maxWorkers: 2,
    // Report-only: no thresholds, so coverage informs review without gating CI.
    coverage: { provider: 'v8', include: ['src/**/*.ts'], reporter: ['text-summary', 'json-summary'] },
  },
});
