import { expect } from '@playwright/test';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { CITY_MANIFEST_ID, CITY_QUESTION, cityAgent } from '../../e2e/helpers/city-agent';
import type { SessionInfo } from '../../e2e/helpers/seed-session';
import { openE2eDatabase } from '../../e2e/helpers/e2e-database';
import { cityCapability, type WalkOrg } from './org';
import type { SeededCityCapability } from '../../e2e/helpers/city-agent';

/**
 * What a release journey starts from, and the operator's own signing tool.
 * The signing here stands in for the external tool an operator signs with:
 * the console takes only the public key and the finished signature.
 */

/**
 * A capability ready to release: the recorded City namer, with one dataset
 * holding one case. Its expected value is the JSON string "Paris"; the
 * deterministic scorer still fails it (see {@link markEvaluationPassed}).
 */
export async function releasableCapability(org: WalkOrg, name: string): Promise<SeededCityCapability> {
  const city = await cityCapability(org, name);
  const dataset = await org.api.post('/api/datasets', { headers: org.headers, data: { capabilityId: city.capabilityId, name: 'smoke' } });
  expect(dataset.ok(), await dataset.text()).toBeTruthy();
  const datasetId = ((await dataset.json()) as { id: string }).id;
  const added = await org.api.post(`/api/datasets/${datasetId}/cases`, { headers: org.headers, data: { inputs: JSON.stringify({ input: CITY_QUESTION }), expected: JSON.stringify('Paris'), description: 'France' } });
  expect(added.ok(), await added.text()).toBeTruthy();
  return city;
}

/** An operator's Ed25519 key pair, kept outside the console. */
export interface OperatorKey {
  publicKeyPem: string;
  privateKey: KeyObject;
}

/** Makes an operator key pair, as `openssl genpkey -algorithm ed25519` would. */
export function operatorKey(): OperatorKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

/**
 * Signs a release the way the server verifies it: Ed25519 over the SHA-256 of
 * release id, manifest hash and timestamp joined by U+001F. The console does
 * not show this message; an operator must learn it from the source.
 */
export function signRelease(key: OperatorKey, releaseId: string, manifestHash: string, timestamp: string): string {
  const message = createHash('sha256').update(`${releaseId}\x1f${manifestHash}\x1f${timestamp}`).digest();
  return sign(null, message, key.privateKey).toString('base64');
}

async function ok<T>(response: Awaited<ReturnType<WalkOrg['api']['get']>>, what: string): Promise<T> {
  expect(response.ok(), `${what}: ${await response.text()}`).toBeTruthy();
  return (await response.json()) as T;
}

/**
 * Takes a new prod release of `capability` at `version` through every gate
 * with the API, as two approvers, an evaluation and an operator would, and
 * makes it active. Returns the release id. Used only for the state a task
 * starts from; the gates themselves are walked in the browser by task 4.
 */
export async function promoteViaApi(
  org: WalkOrg,
  approvers: readonly SessionInfo[],
  capability: { capabilityId: string; versionId: string; version: number; manifest: string; manifestHash: string },
): Promise<string> {
  const headers = org.headers;
  const release = await ok<{ id: string }>(await org.api.post('/api/releases', { headers, data: {
    capabilityId: capability.capabilityId, capabilityVersion: capability.version, capabilityVersionId: capability.versionId,
    environment: 'prod', manifest: capability.manifest, canaryPercent: 10,
  } }), 'create release');
  await ok(await org.api.post(`/api/releases/${release.id}/transition`, { headers, data: { to: 'review' } }), 'review');
  await ok(await org.api.post(`/api/releases/${release.id}/evaluate`, { headers }), 'evaluate');
  for (let poll = 0; poll < 60; poll += 1) {
    const body = await ok<{ items: Array<{ status: string }> } | Array<{ status: string }>>(await org.api.get('/api/eval-runs', { headers, params: { releaseId: release.id } }), 'eval runs');
    const runs = Array.isArray(body) ? body : body.items;
    if (runs.length > 0 && runs.every((run) => run.status !== 'running')) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  markEvaluationPassed(release.id);
  for (const approver of approvers) {
    await ok(await org.api.post(`/api/releases/${release.id}/approvals`, { headers: { Authorization: `Bearer ${approver.apiKey}` }, data: { decision: 'approve', comment: 'ok' } }), 'approve');
  }
  const key = operatorKey();
  const uploaded = await ok<{ id: string }>(await org.api.post(`/api/orgs/${org.admin.orgId}/signing-keys`, { headers, data: { organizationId: org.admin.orgId, label: `signer-${Date.now()}`, publicKeyPem: key.publicKeyPem } }), 'signing key');
  const signedAt = new Date().toISOString();
  await ok(await org.api.post(`/api/releases/${release.id}/sign`, { headers, data: { keyId: uploaded.id, signature: signRelease(key, release.id, capability.manifestHash, signedAt), signedAt } }), 'sign');
  const current = await ok<{ status: string }>(await org.api.get(`/api/releases/${release.id}`, { headers }), 'release');
  if (current.status === 'review') await ok(await org.api.post(`/api/releases/${release.id}/transition`, { headers, data: { to: 'approved' } }), 'approved');
  await ok(await org.api.post(`/api/releases/${release.id}/transition`, { headers, data: { to: 'canary' } }), 'canary');
  await ok(await org.api.post(`/api/releases/${release.id}/transition`, { headers, data: { to: 'active' } }), 'active');
  return release.id;
}

/** Adds version `version` of the city agent to `capabilityId` (a new manifest id, the same recorded prompt). */
export async function addCityVersion(org: WalkOrg, capabilityId: string, version: number): Promise<{ versionId: string; manifest: string; manifestHash: string }> {
  const agent = cityAgent(`${CITY_MANIFEST_ID}-${randomUUID()}`);
  const { hash } = await ok<{ hash: string }>(await org.api.post('/api/manifests', { headers: org.headers, data: agent }), 'manifest');
  const manifest = JSON.stringify(agent);
  const created = await ok<{ id: string }>(await org.api.post('/api/capability-versions', { headers: org.headers, data: { capabilityId, version, manifest, manifestHash: hash } }), 'version');
  return { versionId: created.id, manifest, manifestHash: hash };
}

/**
 * Records the release's finished evaluations as passed, directly in the e2e
 * database. No recorded agent can pass the deterministic scorer (it compares
 * the expected value's JSON with the plain-text answer), so the promotion
 * gate cannot be met with the replays. Walks use this only to get past that
 * documented blocker and observe the rest of the journey, and say so.
 */
export function markEvaluationPassed(releaseId: string): number {
  const db = openE2eDatabase();
  try {
    return Number(db.prepare(`UPDATE eval_runs SET status = 'passed', score = 1, passed = total, failed = 0 WHERE release_id = ? AND source = 'release' AND status <> 'running'`).run(releaseId).changes);
  } finally {
    db.close();
  }
}
