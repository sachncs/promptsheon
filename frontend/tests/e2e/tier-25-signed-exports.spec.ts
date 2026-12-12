import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from '@playwright/test';
import { bootstrapAdminViaApi, clearClientState, seedSession } from './helpers/seed-session';
import { expectNoWcagViolations } from './helpers/axe';

// A signed compliance export verifies only against the exact bytes the server
// sent, so the console must save them unchanged, with the signature beside
// them. The server is held to bytes no JSON.stringify would produce (odd
// spacing, key order) and to known signature headers; the server side of
// signing, key ids and paging is covered by
// packages/server/test/export-signing.test.ts and the CLI's verify by
// packages/cli/test/evidence-signing.test.ts.

const SIGNATURE = 'c2lnbmF0dXJlLWJ5dGVz';
const KEY_ID = 'ed25519:0123456789abcdef';
const signedHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'x-promptsheon-signature': SIGNATURE,
  'x-promptsheon-signature-key-id': KEY_ID,
  'x-promptsheon-signature-algorithm': 'ed25519',
};

function record(id: string, occurredAt: string) {
  return {
    id, eventType: 'model.called', schemaVersion: '1.0', occurredAt, organizationId: 'org-e2e', correlationId: `c-${id}`,
    traceId: null, executionId: null, agentHash: null, stepId: null, retentionClass: 'standard', payload: {}, payloadHash: 'h', createdAt: occurredAt,
  };
}

async function signedIn(page: Page, baseURL: string | undefined, name: string): Promise<void> {
  if (!baseURL) throw new Error('E2E base URL is required');
  const stamp = Date.now();
  const admin = await bootstrapAdminViaApi(baseURL, { orgName: `${name} Org ${stamp}`, adminEmail: `${name.toLowerCase().replaceAll(' ', '-')}-${stamp}@promptsheon.test` });
  await clearClientState(page);
  await seedSession(page, admin);
}

/** Collects the next `count` downloads the page starts, by suggested file name. */
async function downloads(page: Page, count: number, start: () => Promise<void>): Promise<Map<string, Download>> {
  const seen = new Map<string, Download>();
  const all = new Promise<void>((resolve) => {
    page.on('download', (download) => {
      seen.set(download.suggestedFilename(), download);
      if (seen.size === count) resolve();
    });
  });
  await start();
  await all;
  return seen;
}

async function bytesOf(download: Download | undefined): Promise<string> {
  if (!download) throw new Error('download missing');
  const path = await download.path();
  return readFile(path, 'utf8');
}

test.describe('tier 25: signed compliance exports saved byte for byte', () => {
  test('the evidence export saves the served bytes and their signature, and the timeline pages by cursor', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 25 evidence');
    const sameInstant = '2026-12-12T10:00:00.000Z';
    const cursors: Array<string | null> = [];
    await page.route('**/api/evidence?*', async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      cursors.push(cursor);
      // Two pages whose records share one timestamp: paging by time would skip the second page's record.
      const body = cursor === null
        ? { items: [record('e-1', sameInstant)], total: 1, nextCursor: 'cursor-after-e-1' }
        : { items: [record('e-2', sameInstant)], total: 1, nextCursor: null };
      await route.fulfill({ status: 200, json: body });
    });
    const served = `{"schemaVersion":"1.0",  "organizationId":"org-e2e","exportedAt":"${sameInstant}","filters":{},"cursor":null,"nextCursor":null,"items":[${JSON.stringify(record('e-1', sameInstant))}]}`;
    await page.route('**/api/evidence/export?*', (route) => route.fulfill({ status: 200, headers: signedHeaders, body: served }));

    await page.goto('/app/evidence');
    await expect(page.getByText('model.called').first()).toBeVisible();
    await expectNoWcagViolations(page, 'the evidence page');

    await page.getByRole('button', { name: 'Load older records' }).click();
    await expect(page.getByText('model.called')).toHaveCount(2);
    expect(cursors).toEqual([null, 'cursor-after-e-1']);
    await expect(page.getByRole('button', { name: 'Load older records' })).toHaveCount(0);

    const saved = await downloads(page, 2, () => page.getByRole('button', { name: 'Export JSON' }).click());
    expect(await bytesOf(saved.get('promptsheon-evidence.json'))).toBe(served);
    expect(JSON.parse(await bytesOf(saved.get('promptsheon-evidence.json.sig')))).toEqual({ algorithm: 'ed25519', keyId: KEY_ID, signature: SIGNATURE });
  });

  test('an unsigned export saves no signature file', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 25 unsigned');
    await page.route('**/api/evidence?*', (route) => route.fulfill({ status: 200, json: { items: [], total: 0, nextCursor: null } }));
    const served = '{"schemaVersion":"1.0","organizationId":"org-e2e","exportedAt":"2026-12-12T10:00:00.000Z","items":[]}';
    await page.route('**/api/evidence/export?*', (route) => route.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: served }));

    await page.goto('/app/evidence');
    const saved = await downloads(page, 1, () => page.getByRole('button', { name: 'Export JSON' }).click());
    expect([...saved.keys()]).toEqual(['promptsheon-evidence.json']);
    expect(await bytesOf(saved.get('promptsheon-evidence.json'))).toBe(served);
  });

  test('the audit report saves the served bytes and their signature', async ({ page, baseURL }) => {
    await signedIn(page, baseURL, 'Tier 25 audit');
    const report = {
      id: 'rpt-1', generatedAt: '2026-12-12T10:00:00.000Z', generatedBy: 'u-admin', organizationId: 'org-e2e', range: { from: null, to: null },
      filters: {}, entryCount: 0, chainValid: true, chainHead: 'head', chainVerifiedAt: '2026-12-12T10:00:00.000Z',
      signature: { algorithm: 'sha256', value: 'abc' }, entries: [],
    };
    // Indented, as JSON.stringify(report) would never write it.
    const served = JSON.stringify(report, null, 3);
    await page.route('**/api/audit/report*', (route) => route.fulfill({ status: 200, headers: signedHeaders, body: served }));

    await page.goto('/app/audit/reports');
    await page.getByRole('button', { name: 'Generate report' }).click();
    const download = page.getByRole('button', { name: 'Download signed JSON' });
    await expect(download).toBeVisible();
    await expectNoWcagViolations(page, 'the audit reports page with a report');

    const saved = await downloads(page, 2, () => download.click());
    expect(await bytesOf(saved.get('audit-report-org-e2e-2026-12-12.json'))).toBe(served);
    expect(JSON.parse(await bytesOf(saved.get('audit-report-org-e2e-2026-12-12.json.sig')))).toEqual({ algorithm: 'ed25519', keyId: KEY_ID, signature: SIGNATURE });
  });
});
