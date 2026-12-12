import { expect, request, test } from '@playwright/test';
import { bootstrapAdminViaApi, seedSession } from './helpers/seed-session';
import { toast } from './helpers/toast';
import { expectNoWcagViolations } from './helpers/axe';

test.describe('tier 17: proposed dataset cases', () => {
  test('a reviewer sees the cases agent runs proposed for a dataset and accepts one with a reason', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, {
      orgName: `Proposals Org ${stamp}`,
      adminEmail: `proposals-${stamp}@promptsheon.test`,
    });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    const workspace = await api.post('/api/workspaces', { headers, data: { name: `Proposals ${stamp}`, organization: admin.orgName } });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const project = await api.post('/api/projects', { headers, data: { workspaceId: ((await workspace.json()) as { id: string }).id, name: 'Reviews', description: '' } });
    expect(project.ok(), await project.text()).toBeTruthy();
    const capability = await api.post('/api/capabilities', { headers, data: { projectId: ((await project.json()) as { id: string }).id, name: 'Review tagger', description: '' } });
    expect(capability.ok(), await capability.text()).toBeTruthy();
    const capabilityId = ((await capability.json()) as { id: string }).id;
    await api.dispose();

    await seedSession(page, admin);
    await page.goto(`/app/capabilities/${capabilityId}/datasets`);
    await page.getByLabel('Name').fill('tagging-suite');
    await page.getByRole('button', { name: 'Create dataset' }).click();
    await page.getByRole('button', { name: 'tagging-suite' }).click();

    // A new dataset has no proposals: this comes from the real server.
    await expect(page.getByRole('heading', { name: 'Proposed cases' })).toBeVisible();
    await expect(page.getByText('No proposed cases are waiting.')).toBeVisible();

    // Proposals are filed by agent runs, which need a model, so the list and
    // the decision are answered here; the server side of both is covered by
    // packages/server/test/case-proposals.test.ts.
    const proposalId = '6f1c2d3e-4a5b-4c6d-8e7f-901234567890';
    const proposal = {
      id: proposalId,
      datasetId: 'dataset',
      proposedBy: 'agent:review-tagger',
      executionId: 'run-42',
      rationale: 'The run tagged a mixed review as praise only.',
      proposedAt: '2026-12-01T10:00:00.000Z',
      case: { inputs: '{"review":"Love it, but it crashes"}', expected: '{"tags":["praise","complaint"]}', description: 'Mixed praise and complaint' },
    };
    let decided = false;
    let decisionBody: unknown;
    await page.route('**/api/datasets/*/proposals', (route) => route.fulfill({ json: { items: decided ? [] : [proposal] } }));
    await page.route(`**/api/datasets/*/proposals/${proposalId}/decision`, async (route) => {
      decisionBody = route.request().postDataJSON();
      decided = true;
      await route.fulfill({ json: { decision: 'accepted', proposalId, case: { id: 'case-1', datasetId: 'dataset', seq: 1, inputs: proposal.case.inputs, expected: proposal.case.expected, description: proposal.case.description } } });
    });
    await page.reload();
    await page.getByRole('button', { name: 'tagging-suite' }).click();

    const item = page.getByRole('listitem', { name: 'Proposed case: Mixed praise and complaint' });
    await expect(item).toContainText('The run tagged a mixed review as praise only.');
    await expect(item).toContainText('{"tags":["praise","complaint"]}');
    await expectNoWcagViolations(page, 'the dataset page with a proposed case');
    const accept = item.getByRole('button', { name: 'Accept into dataset' });
    // A decision needs a reason.
    await expect(accept).toBeDisabled();
    await expect(item.getByRole('button', { name: 'Reject' })).toBeDisabled();
    await item.getByLabel('Reason for your decision').fill('Mixed reviews need both tags');
    await accept.click();

    await expect(toast(page, 'Case added to the dataset')).toBeVisible();
    expect(decisionBody).toEqual({ accept: true, reason: 'Mixed reviews need both tags' });
    await expect(page.getByText('No proposed cases are waiting.')).toBeVisible();
  });

  test('pages through a capability\'s datasets, page N of M', async ({ page, baseURL }) => {
    if (!baseURL) throw new Error('E2E base URL is required');
    const stamp = Date.now();
    const admin = await bootstrapAdminViaApi(baseURL, { orgName: `Dataset Pages Org ${stamp}`, adminEmail: `dataset-pages-${stamp}@promptsheon.test` });
    const api = await request.newContext({ baseURL });
    const headers = { Authorization: `Bearer ${admin.apiKey}` };
    const workspace = await api.post('/api/workspaces', { headers, data: { name: `Dataset Pages ${stamp}`, organization: admin.orgName } });
    expect(workspace.ok(), await workspace.text()).toBeTruthy();
    const project = await api.post('/api/projects', { headers, data: { workspaceId: ((await workspace.json()) as { id: string }).id, name: 'Reviews', description: '' } });
    expect(project.ok(), await project.text()).toBeTruthy();
    const capability = await api.post('/api/capabilities', { headers, data: { projectId: ((await project.json()) as { id: string }).id, name: 'Review tagger', description: '' } });
    expect(capability.ok(), await capability.text()).toBeTruthy();
    const capabilityId = ((await capability.json()) as { id: string }).id;
    // One more than a page of 20, so the last page holds one dataset.
    for (let index = 0; index < 21; index += 1) {
      const created = await api.post('/api/datasets', { headers, data: { capabilityId, name: `set-${String(index).padStart(2, '0')}` } });
      expect(created.ok(), await created.text()).toBeTruthy();
    }
    await api.dispose();

    await seedSession(page, admin);
    await page.goto(`/app/capabilities/${capabilityId}/datasets`);
    const pages = page.getByRole('navigation', { name: 'Dataset pages' });
    await expect(pages).toContainText('Page 1 of 2');
    await expect(page.getByText('21 configured')).toBeVisible();
    await expect(page.getByRole('button', { name: /^set-\d\d$/ })).toHaveCount(20);
    await expect(pages.getByRole('button', { name: 'Previous' })).toBeDisabled();
    const firstPage = await page.getByRole('button', { name: /^set-\d\d$/ }).allTextContents();

    await pages.getByRole('button', { name: 'Next' }).click();
    await expect(pages).toContainText('Page 2 of 2');
    await expect(page.getByRole('button', { name: /^set-\d\d$/ })).toHaveCount(1);
    await expect(pages.getByRole('button', { name: 'Next' })).toBeDisabled();
    const lastPage = await page.getByRole('button', { name: /^set-\d\d$/ }).allTextContents();
    // Every dataset is on exactly one page.
    expect(new Set([...firstPage, ...lastPage]).size).toBe(21);
    await expectNoWcagViolations(page, 'the datasets page on its last page');

    await pages.getByRole('button', { name: 'Previous' }).click();
    await expect(pages).toContainText('Page 1 of 2');
  });
});
