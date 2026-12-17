import { expect, request, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, type SessionInfo } from './seed-session';
import { claudeTimeout, connectReplayedClaude } from './claude';

// The request and answers of tier 14, so every model call replays the exchanges it recorded.
const REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';
const ANSWER = 'Yes, assume that.';
/** The go-live cutoff the Review tagger's builds are made with unless a journey says otherwise. */
export const GO_LIVE_CUTOFF = '2026-11-01T00:00:00Z';
/** The settings the Review tagger is built with by default: its plan declares the go-live cutoff. */
const DEFAULT_SETTINGS: Readonly<Record<string, string>> = { 'go-live-cutoff': GO_LIVE_CUTOFF };

/** The parts of an intent the journeys read. */
export interface IntentView {
  id: string;
  head: { seq: number; questions: Array<{ assumptionId: string }>; spec: { examples: Array<{ id: string; status: string }> } };
  gaps: unknown[];
}

/**
 * Takes the tier 14 request to a confirmed, planned and built intent through
 * the API, as that journey does through the page: answering every question,
 * accepting every example, then planning and building with `settings`.
 */
async function buildIntent(api: APIRequestContext, headers: Record<string, string>, workspaceId: string, projectId: string, settings: Readonly<Record<string, string>>): Promise<IntentView> {
  const send = async (path: string, data: object): Promise<IntentView> => {
    const response = await api.post(path, { headers, data, timeout: claudeTimeout(30_000) });
    expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
    return (await response.json()) as IntentView;
  };
  let intent = await send('/api/intents', { workspaceId, request: REQUEST });
  for (let round = 0; intent.head.questions.length > 0; round += 1) {
    expect(round, 'elicitation kept asking').toBeLessThan(8);
    intent = await send(`/api/intents/${intent.id}/answers`, {
      fromSeq: intent.head.seq,
      answers: intent.head.questions.map((question) => ({ assumptionId: question.assumptionId, answer: ANSWER })),
    });
  }
  for (const example of intent.head.spec.examples.filter((item) => item.status !== 'accepted')) {
    intent = await send(`/api/intents/${intent.id}/examples/${example.id}`, { fromSeq: intent.head.seq, decision: 'accept' });
  }
  expect(intent.gaps).toEqual([]);
  await send(`/api/intents/${intent.id}/confirm`, { seq: intent.head.seq });
  await send(`/api/intents/${intent.id}/plan`, { seq: intent.head.seq });
  await send(`/api/intents/${intent.id}/builds`, { seq: intent.head.seq, projectId, capabilityName: 'Review tagger', settings });
  return intent;
}

/**
 * A new organization, with replayed Claude, a workspace and a project, and
 * the tier 14 intent confirmed, planned and built in it, with its go-live
 * cutoff set unless `settings` says otherwise. `tier` names the organization
 * and its admin, so each journey's data stays its own.
 */
export async function organizationWithBuiltIntent(baseURL: string, tier: number, settings: Readonly<Record<string, string>> = DEFAULT_SETTINGS): Promise<{ admin: SessionInfo; intent: IntentView; workspaceId: string; projectId: string }> {
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Tier ${tier} Org ${stamp}`, adminEmail: `tier-${tier}-${stamp}@promptsheon.test` });
  const api = await request.newContext({ baseURL });
  try {
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    await connectReplayedClaude(api, baseURL, admin.apiKey);
    const workspace = await api.post('/api/workspaces', { headers, data: { name: `Tier ${tier} workspace ${stamp}`, organization: admin.orgName } });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const workspaceId = ((await workspace.json()) as { id: string }).id;
    const project = await api.post('/api/projects', { headers, data: { workspaceId, name: 'Reviews', description: '' } });
    expect(project.ok(), await project.text()).toBeTruthy();
    const projectId = ((await project.json()) as { id: string }).id;
    const intent = await buildIntent(api, headers, workspaceId, projectId, settings);
    return { admin, intent, workspaceId, projectId };
  } finally {
    await api.dispose();
  }
}
