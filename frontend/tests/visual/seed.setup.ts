import { expect, test as setup } from '@playwright/test';
import { connectReplayedClaude } from '../e2e/helpers/claude';
import {
  VISUAL_INTENT_REQUEST,
  VISUAL_PROJECT_NAME,
  VISUAL_WORKSPACE_NAME,
  adminApi,
  okJson,
  visualAdmin,
} from './fixture';

// Runs once, before every browser project, on the visual run's own empty
// database. It refuses a database that already holds a workspace, because a
// baseline taken against leftover data would not reproduce elsewhere.
setup('seed the visual database', async ({ baseURL }) => {
  if (!baseURL) throw new Error('baseURL not provided');
  const admin = await visualAdmin(baseURL);
  const api = await adminApi(baseURL, admin);
  try {
    const existing = await okJson<{ items: unknown[] }>(await api.get('/api/workspaces'), 'listing workspaces');
    expect(existing.items, 'the visual run must start on an empty database').toHaveLength(0);

    await connectReplayedClaude(api, baseURL, admin.apiKey);
    const workspace = await okJson<{ id: string }>(
      await api.post('/api/workspaces', { data: { name: VISUAL_WORKSPACE_NAME, organization: admin.orgName } }),
      'creating the workspace',
    );
    await okJson(
      await api.post('/api/projects', { data: { workspaceId: workspace.id, name: VISUAL_PROJECT_NAME, description: '' } }),
      'creating the project',
    );
    await okJson(
      await api.post('/api/intents', { data: { workspaceId: workspace.id, request: VISUAL_INTENT_REQUEST }, timeout: 60_000 }),
      'drafting the intent',
    );
  } finally {
    await api.dispose();
  }
});
