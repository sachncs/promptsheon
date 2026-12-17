import { devices, type PlaywrightTestConfig, type Project } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The browser harness both Playwright configurations share: the ports, the
 * servers they start and the browsers they run in. Every invocation starts
 * its own servers on a fresh database, so no run sees another's data.
 */

const PORT = process.env['PROMPTSHEON_E2E_PORT'] ?? '3000';
const BACKEND_PORT = process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081';
const CLAUDE_PORT = process.env['PROMPTSHEON_E2E_CLAUDE_PORT'] ?? '8091';

/** The frontend origin every spec navigates against. */
export const BASE_URL = `http://127.0.0.1:${PORT}`;
const CLAUDE_URL = `http://127.0.0.1:${CLAUDE_PORT}`;

/** The browser engines the suite proves the product on. */
export const BROWSERS = ['chromium', 'firefox', 'webkit'] as const;

/** One of {@link BROWSERS}. */
export type BrowserName = (typeof BROWSERS)[number];

const BROWSER_DEVICES: Record<BrowserName, Project['use']> = {
  chromium: devices['Desktop Chrome'],
  firefox: devices['Desktop Firefox'],
  webkit: devices['Desktop Safari'],
};

/** The environment variable that picks the browser a functional run uses. */
const BROWSER_ENV = 'PROMPTSHEON_E2E_BROWSER';

/**
 * The one browser a functional run covers: PROMPTSHEON_E2E_BROWSER, or
 * Chromium when it is unset. An unknown name fails the run rather than
 * silently testing less.
 *
 * A run covers one browser because the functional specs change shared server
 * state (autonomy settings, the playground cache, curated knowledge) and
 * several of them assert the state a fresh installation starts in. Each
 * invocation starts the servers on a new database, so running the browsers
 * one invocation at a time gives each the installation its specs expect.
 */
export function selectedBrowser(): BrowserName {
  const requested = process.env[BROWSER_ENV]?.trim() || 'chromium';
  const browser = BROWSERS.find((name) => name === requested);
  if (!browser) throw new Error(`${BROWSER_ENV}=${requested} is not one of ${BROWSERS.join(', ')}`);
  return browser;
}

/** The Playwright project for `browser`, with the given extra project settings. */
export function browserProject(browser: BrowserName, extra: Omit<Project, 'name'> = {}): Project {
  return { ...extra, name: browser, use: { ...BROWSER_DEVICES[browser], ...extra.use } };
}

// The suite never reaches a live model. Claude is a local endpoint that
// replays the exchanges recorded in tests/e2e/claude-cassettes and refuses
// (HTTP 501) any request it has no recording for. Setting
// PROMPTSHEON_CLAUDE_RECORD=1 for a local run records missing exchanges from
// the real API with the key in the repository .env; recording refuses in CI.
const CLAUDE_REPLAY_COMMAND = `cd ../packages/server && node --import tsx evals/claude-replay.ts --cassettes ../../frontend/tests/e2e/claude-cassettes --port ${CLAUDE_PORT}`;

const UNSET_PROVIDER_ENV = [
  'PROMPTSHEON_CLAUDE_RECORD',
  'PROMPTSHEON_LLM_PROVIDER',
  'PROMPTSHEON_LLM_MODEL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'LLM_BASE_URL',
  'OPENAI_BASE_URL',
].map((name) => `-u ${name}`).join(' ');

/** The environment variable naming the SQLite file the API serves; set for every test worker. */
export const DB_PATH_ENV = 'PROMPTSHEON_E2E_DB_PATH';

/**
 * The replay endpoint, the API and the frontend, on a database created for
 * this invocation. The path is fixed when the configuration loads, so every
 * project in one invocation shares the database.
 */
export function e2eWebServers(): NonNullable<PlaywrightTestConfig['webServer']> {
  const databasePath = process.env[DB_PATH_ENV]
    ?? join(mkdtempSync(join(tmpdir(), 'promptsheon-e2e-')), 'test.db');
  // Test workers load this configuration again and inherit the runner's
  // environment, so publishing the path here gives them the database the
  // servers use rather than a second, empty one (see tests/e2e/helpers/e2e-database.ts).
  process.env[DB_PATH_ENV] = databasePath;

  // The backend reaches Anthropic only through ANTHROPIC_BASE_URL, so the
  // provider probe, the playground and agent executions all run the production
  // client against the replay endpoint. Its only key is the placeholder the
  // specs save during onboarding, so the suite also proves a key saved at
  // runtime reaches model calls; the endpoint never forwards it.
  const backendEnv = [
    `PROMPTSHEON_PORT=${BACKEND_PORT}`,
    `PROMPTSHEON_FRONTEND_PORT=${PORT}`,
    `PROMPTSHEON_DB_PATH=${databasePath}`,
    'PROMPTSHEON_AUTH=true',
    'PROMPTSHEON_JWT_SECRET=e2e-only-secret-with-at-least-32-characters',
    'PROMPTSHEON_E2E=true',
    'PROMPTSHEON_RATE_LIMIT_MAX=10000',
    // The only programs e2e preconditions may run, one that passes and one that fails; any other is refused, as on a server that lists none.
    'PROMPTSHEON_PRECONDITION_EXECUTABLES=/usr/bin/true,/usr/bin/false',
    `ANTHROPIC_BASE_URL=${CLAUDE_URL}`,
  ].join(' ');

  return [
    {
      command: CLAUDE_REPLAY_COMMAND,
      // The endpoint serves POST /v1/messages only, so readiness is the open port.
      port: Number(CLAUDE_PORT),
      reuseExistingServer: false,
      timeout: 30_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: `cd .. && pnpm --dir packages/shared build && env ${UNSET_PROVIDER_ENV} ${backendEnv} pnpm --dir packages dev`,
      url: BASE_URL,
      // Never attach to an unrelated process that happens to own the port.
      // The dev command starts both the frontend and the API; reusing only the
      // frontend leaves the API unavailable and can produce misleading failures.
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ];
}
