import { request, type APIRequestContext } from '@playwright/test';
import { bootstrapAdminViaApi, type SessionInfo } from '../e2e/helpers/seed-session';

/**
 * The data every visual baseline is taken against. The visual run starts on
 * an empty database, the setup project creates exactly this once, and no
 * visual test changes it, so each browser photographs the same state.
 */
export const VISUAL_ADMIN = {
  orgName: 'Visual Org',
  adminName: 'Visual Admin',
  adminEmail: 'visual@promptsheon.test',
} as const;

/** The one workspace and project in the visual database. */
export const VISUAL_WORKSPACE_NAME = 'Customer insights';
export const VISUAL_PROJECT_NAME = 'Reviews';

/**
 * The intent the detail baseline shows. It is the request tier 14 recorded,
 * so drafting it is answered from tests/e2e/claude-cassettes and never
 * reaches a live model.
 */
export const VISUAL_INTENT_REQUEST = 'An agent that reads each new customer review of our app and tags it as praise, complaint or feature request, so the product team can see trends. It never replies to the reviewer.';

/** The admin of the visual database; bootstrapping is idempotent, so every caller gets the same admin. */
export function visualAdmin(baseURL: string): Promise<SessionInfo> {
  return bootstrapAdminViaApi(baseURL, VISUAL_ADMIN);
}

/** An API client that acts as `admin`. The caller disposes it. */
export function adminApi(baseURL: string, admin: SessionInfo): Promise<APIRequestContext> {
  return request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${admin.apiKey}` } });
}

/** Reads a JSON body, failing with the response text when the call did not succeed. */
export async function okJson<T>(response: Awaited<ReturnType<APIRequestContext['get']>>, what: string): Promise<T> {
  if (!response.ok()) throw new Error(`${what} failed: ${response.status()} ${await response.text()}`);
  return (await response.json()) as T;
}

/** The id of the one visual workspace. */
export async function visualWorkspaceId(api: APIRequestContext): Promise<string> {
  const body = await okJson<{ items: Array<{ id: string; name: string }> }>(await api.get('/api/workspaces'), 'listing workspaces');
  const workspace = body.items.find((row) => row.name === VISUAL_WORKSPACE_NAME);
  if (!workspace) throw new Error('the visual workspace is missing; the visual-setup project must run first');
  return workspace.id;
}

/** The id of the one visual intent. */
export async function visualIntentId(api: APIRequestContext, workspaceId: string): Promise<string> {
  const body = await okJson<{ items: Array<{ id: string; request: string }> }>(
    await api.get('/api/intents', { params: { workspaceId } }),
    'listing intents',
  );
  const intent = body.items.find((row) => row.request === VISUAL_INTENT_REQUEST);
  if (!intent) throw new Error('the visual intent is missing; the visual-setup project must run first');
  return intent.id;
}
