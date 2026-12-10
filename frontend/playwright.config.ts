import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PORT = process.env['PROMPTSHEON_E2E_PORT'] ?? '3000';
const BACKEND_PORT = process.env['PROMPTSHEON_E2E_BACKEND_PORT'] ?? '8081';
const CLAUDE_PORT = process.env['PROMPTSHEON_E2E_CLAUDE_PORT'] ?? '8091';
const DATABASE_PATH = process.env['PROMPTSHEON_E2E_DB_PATH']
  ?? join(mkdtempSync(join(tmpdir(), 'promptsheon-e2e-')), 'test.db');
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CLAUDE_URL = `http://127.0.0.1:${CLAUDE_PORT}`;

// The suite never reaches a live model. Claude is a local endpoint that
// replays the exchanges recorded in tests/e2e/claude-cassettes and refuses
// (HTTP 501) any request it has no recording for. Setting
// PROMPTSHEON_CLAUDE_RECORD=1 for a local run records missing exchanges from
// the real API with the key in the repository .env; recording refuses in CI.
const CLAUDE_REPLAY_COMMAND = `cd ../packages/server && node --import tsx evals/claude-replay.ts --cassettes ../../frontend/tests/e2e/claude-cassettes --port ${CLAUDE_PORT}`;

// The backend reaches Anthropic only through ANTHROPIC_BASE_URL, so the
// provider probe, the playground and agent executions all run the production
// client against the replay endpoint. Its only key is the placeholder the
// specs save during onboarding, so the suite also proves a key saved at
// runtime reaches model calls; the endpoint never forwards it.
const BACKEND_ENV = [
  `PROMPTSHEON_PORT=${BACKEND_PORT}`,
  `PROMPTSHEON_FRONTEND_PORT=${PORT}`,
  `PROMPTSHEON_DB_PATH=${DATABASE_PATH}`,
  'PROMPTSHEON_AUTH=true',
  'PROMPTSHEON_JWT_SECRET=e2e-only-secret-with-at-least-32-characters',
  'PROMPTSHEON_E2E=true',
  'PROMPTSHEON_RATE_LIMIT_MAX=10000',
  `ANTHROPIC_BASE_URL=${CLAUDE_URL}`,
].join(' ');
const UNSET_PROVIDER_ENV = [
  'PROMPTSHEON_CLAUDE_RECORD',
  'PROMPTSHEON_LLM_PROVIDER',
  'PROMPTSHEON_LLM_MODEL',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'LLM_BASE_URL',
  'OPENAI_BASE_URL',
].map((name) => `-u ${name}`).join(' ');

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: BASE_URL,
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: [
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
      command: `cd .. && pnpm --dir packages/shared build && env ${UNSET_PROVIDER_ENV} ${BACKEND_ENV} pnpm --dir packages dev`,
      url: BASE_URL,
      // Never attach to an unrelated process that happens to own the port.
      // The dev command starts both the frontend and the API; reusing only the
      // frontend leaves the API unavailable and can produce misleading failures.
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});
