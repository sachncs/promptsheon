import { defineConfig } from '@playwright/test';
import { BASE_URL, BROWSERS, browserProject, e2eWebServers } from './playwright.shared';

/** Tall enough to keep most of each app screen, which scrolls inside its main region. */
const VISUAL_VIEWPORT = { width: 1280, height: 1600 };

/**
 * Visual baselines of the key screens, one set per browser and platform.
 *
 * It runs apart from the functional suite, so the screens are photographed
 * against a database holding only what tests/visual/seed.setup.ts creates.
 * Unlike the functional suite it runs every browser in one invocation: the
 * setup project seeds the data once and no visual test changes it.
 * Baselines are stored per platform: font rasterisation differs between macOS
 * and Linux, so CI (Linux) compares against baselines generated on Linux, in
 * the official Playwright image, never against ones taken on a laptop.
 *
 * Update after an intentional UI change:
 *   pnpm --dir frontend test:visual --update-snapshots
 */
export default defineConfig({
  testDir: './tests/visual',
  snapshotPathTemplate: '{testDir}/{testFileDir}/{testFileName}-snapshots/{platform}/{projectName}/{arg}{ext}',
  timeout: 60_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      // `next dev` overlays its own route indicator; production never renders it.
      stylePath: './tests/visual/hide-dev-overlay.css',
      // Anti-aliasing differs by a few pixels between otherwise identical
      // renders; a real change (a moved control, a new colour) is far larger.
      maxDiffPixelRatio: 0.002,
    },
  },
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  outputDir: 'test-results/visual',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/visual' }]],
  use: {
    baseURL: BASE_URL,
    headless: true,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'visual-setup', testMatch: /seed\.setup\.ts$/ },
    ...BROWSERS.map((browser) => browserProject(browser, {
      testMatch: /\.spec\.ts$/,
      dependencies: ['visual-setup'],
      use: { viewport: VISUAL_VIEWPORT },
    })),
  ],
  webServer: e2eWebServers(),
});
