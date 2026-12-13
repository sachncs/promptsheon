import { defineConfig } from '@playwright/test';
import { BASE_URL, browserProject, e2eWebServers, selectedBrowser } from './playwright.shared';

const BROWSER = selectedBrowser();

/**
 * The UX task walks: eight user tasks walked through the console as a
 * newcomer would, recording steps, time, dead ends and WCAG violations rather
 * than asserting. They are an evaluation, not a gate, so they live outside
 * tests/e2e and run only through this configuration:
 *
 *   PROMPTSHEON_E2E_BROWSER=chromium npx playwright test --config playwright.ux-walks.config.ts
 *
 * playwright.config.ts (testDir ./tests/e2e) and playwright.visual.config.ts
 * (testDir ./tests/visual) never see them. The walks share the functional
 * suite's servers and recorded Claude replays, on a database of their own.
 * PROMPTSHEON_UX_OUT names the folder for screenshots and per-task JSON.
 * PROMPTSHEON_UX_REUSE=1 walks against servers already running on the e2e
 * ports (set PROMPTSHEON_E2E_DB_PATH to their database) instead of starting them.
 */
export default defineConfig({
  testDir: './tests/ux-walks',
  testMatch: /task-\d+-.*\.walk\.ts$/,
  outputDir: `test-results/ux-walks-${BROWSER}`,
  timeout: 300_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    headless: true,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
  projects: [browserProject(BROWSER)],
  ...(process.env['PROMPTSHEON_UX_REUSE'] === '1' ? {} : { webServer: e2eWebServers() }),
});
