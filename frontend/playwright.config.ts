import { defineConfig } from '@playwright/test';
import { BASE_URL, browserProject, e2eWebServers, selectedBrowser } from './playwright.shared';

const BROWSER = selectedBrowser();

/**
 * The functional browser suite: route smoke, journeys, accessibility and the
 * WCAG 2.2 AA scan, in one browser per invocation on a fresh database.
 *
 *   pnpm --dir frontend test:e2e                   Chromium (the default)
 *   PROMPTSHEON_E2E_BROWSER=webkit pnpm --dir frontend test:e2e
 *   pnpm --dir frontend test:e2e:all               Chromium, Firefox, then WebKit
 *
 * CI runs all three. Reports and failure artifacts are kept per browser so
 * one run never overwrites another's. Visual baselines run separately: see
 * playwright.visual.config.ts.
 */
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: `test-results/${BROWSER}`,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  reporter: [['list'], ['html', { open: 'never', outputFolder: `playwright-report/${BROWSER}` }]],
  use: {
    baseURL: BASE_URL,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [browserProject(BROWSER)],
  webServer: e2eWebServers(),
});
