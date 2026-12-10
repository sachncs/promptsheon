import { expect, type APIRequestContext } from '@playwright/test';
import { DEFAULT_LLM_MODEL } from '@promptsheon/shared/config';

/**
 * Anthropic key the suite configures. The backend reaches Claude only through
 * the local replay endpoint (see playwright.config.ts), which answers from
 * recorded exchanges and never forwards the key, so a placeholder is enough.
 */
export const REPLAYED_CLAUDE_KEY = 'sk-ant-e2e-replayed';

/**
 * How long to wait for a result that needs Claude. Replayed answers are
 * instant; while recording (`PROMPTSHEON_CLAUDE_RECORD=1`, local only) they
 * come from the live API, and a multi-stage planner run takes minutes.
 */
export function claudeTimeout(replayedMs: number): number {
  return process.env['PROMPTSHEON_CLAUDE_RECORD'] === '1' ? Math.max(replayedMs, 240_000) : replayedMs;
}

/** The recorded Claude model: the cheapest priced one, as onboarding suggests. */
export const REPLAYED_CLAUDE_MODEL = DEFAULT_LLM_MODEL;

/**
 * Configures Anthropic with the placeholder key through the bootstrap API, as
 * the onboarding provider step does, so executions run on replayed Claude.
 */
export async function connectReplayedClaude(request: APIRequestContext, backendUrl: string, apiKey: string): Promise<void> {
  const response = await request.post(`${backendUrl}/api/bootstrap/llm`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    data: { provider: 'anthropic', model: REPLAYED_CLAUDE_MODEL, apiKey: REPLAYED_CLAUDE_KEY },
  });
  expect(response.ok(), `Claude provider setup failed: ${await response.text()}`).toBeTruthy();
}
