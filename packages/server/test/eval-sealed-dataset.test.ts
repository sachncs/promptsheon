import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory, type OrgRole } from '@promptsheon/shared';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { BackgroundEvalRuns } from '../src/application/background-eval-runs.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalRepo } from '../src/repos/eval.js';
import { registerEvalRoutes } from '../src/routes/eval.js';
import { seedCapability, seedRelease } from './application/release-fixtures.js';
import { buildTestConfig } from './helpers/config.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const ORG = 'org-1';
const ASYNC = { prefer: 'respond-async' };
const SECRET_INPUT = '{"q":"held-out secret"}';

describe('a sealed dataset in the eval routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let background: BackgroundEvalRuns;
  let endpoint: Server;
  let endpointUrl: string;
  let received: string[];
  let evals: EvalRepo;
  let sealedId: string;
  let openId: string;
  let releaseId: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    seedCapability(db, ORG, 'cap-1');
    const datasets = new DatasetRepo(db);
    openId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'Dev' }, ORG)!.id;
    sealedId = datasets.createInOrg({ capabilityId: 'cap-1', name: 'Held out', sealed: true }, ORG)!.id;
    datasets.addCaseInOrg(sealedId, ORG, { inputs: SECRET_INPUT, expected: '"a"' });
    datasets.addCaseInOrg(openId, ORG, { inputs: '{"q":"dev"}', expected: '"b"' });
    releaseId = seedRelease(db, 'cap-1', 1, 'draft').id;
    evals = new EvalRepo(db);

    // Stands in for the caller's endpoint: records every body it is sent.
    received = [];
    endpoint = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      request.on('end', () => {
        received.push(body);
        response.end('"a"');
      });
    });
    await new Promise<void>((listening) => endpoint.listen(0, '127.0.0.1', listening));
    endpointUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/x`;

    background = new BackgroundEvalRuns();
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext(ORG, (request.headers['x-role'] as OrgRole | undefined) ?? 'editor', 'u-editor');
      done();
    });
    registerEvalRoutes(app, evals, new EvaluationAgent(buildTestConfig()), { allowedHosts: [], allowPrivateNetworks: true }, datasets, undefined, background);
    await app.ready();
  });

  afterEach(async () => {
    await background.stop();
    await app.close();
    await new Promise<void>((closed) => endpoint.close(() => closed()));
    db.close();
  });

  const SEALED = { code: 'DATASET_SEALED', message: expect.any(String) as unknown };

  it.each(['editor', 'admin'] as const)('cannot become an external run for a %s', async (role) => {
    const created = await app.inject({
      method: 'POST', url: '/api/eval-runs', headers: { 'x-role': role }, payload: { releaseId, datasetId: sealedId, scorer: 'exact-match' },
    });
    expect(created.statusCode).toBe(422);
    expect(created.json()).toEqual({ error: SEALED });
    expect(evals.listInOrg(ORG, { page: 1, pageSize: 10 }).total).toBe(0);

    const open = await app.inject({ method: 'POST', url: '/api/eval-runs', payload: { releaseId, datasetId: openId, scorer: 'exact-match' } });
    expect(open.statusCode).toBe(201);
  });

  it('is never sent to the endpoint of an external run created before the refusal', async () => {
    const run = evals.createRun({ releaseId, datasetId: sealedId, scorer: 'exact-match', source: 'external' }, ORG)!;
    const started = await app.inject({ method: 'POST', url: '/api/eval/run', headers: ASYNC, payload: { evalRunId: run.id, getActualUrl: endpointUrl } });
    expect(started.statusCode).toBe(422);
    expect(started.json()).toEqual({ error: SEALED });
    await background.stop();
    expect(received).toEqual([]);
  });

  it('is never sent to the endpoint an interrupted external run is resumed against', async () => {
    const run = evals.createRun({ releaseId, datasetId: sealedId, scorer: 'exact-match', source: 'external' }, ORG)!;
    const [sealedCase] = new DatasetRepo(db).findCases(sealedId);
    evals.claimRun(run.id, 'u-editor', 1, [sealedCase!.id]);
    evals.endRuns([run.id], 'interrupted', 'server stopped');
    const resumed = await app.inject({ method: 'POST', url: `/api/eval-runs/${run.id}/resume`, headers: ASYNC, payload: { getActualUrl: endpointUrl } });
    expect(resumed.statusCode).toBe(422);
    expect(resumed.json()).toEqual({ error: SEALED });
    await background.stop();
    expect(received).toEqual([]);
  });

  it('keeps per-case results from everyone but admins, while an open dataset\'s stay readable', async () => {
    const [sealedCase] = new DatasetRepo(db).findCases(sealedId);
    const [openCase] = new DatasetRepo(db).findCases(openId);
    const [sealedRun, openRun] = evals.startReleaseRuns(
      { releaseId, datasetIds: [sealedId, openId], scorer: 'exact-match', startedBy: null, staleBefore: new Date(0).toISOString() }, ORG,
    )!;
    evals.addResult({ runId: sealedRun!.id, caseId: sealedCase!.id, seq: 1, passed: true, actual: SECRET_INPUT, error: '', latencyMs: 1 });
    evals.addResult({ runId: openRun!.id, caseId: openCase!.id, seq: 1, passed: false, actual: 'x', error: '', latencyMs: 1 });

    for (const role of ['editor', 'approver', 'viewer'] as const) {
      const hidden = await app.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun!.id}/results`, headers: { 'x-role': role } });
      expect(hidden.statusCode).toBe(403);
      expect(hidden.json()).toEqual({ error: SEALED });
      expect(hidden.body).not.toContain('held-out secret');
      expect((await app.inject({ method: 'GET', url: `/api/eval-runs/${openRun!.id}/results`, headers: { 'x-role': role } })).statusCode).toBe(200);
    }
    const shown = await app.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun!.id}/results`, headers: { 'x-role': 'admin' } });
    expect(shown.statusCode).toBe(200);
    expect(shown.json()).toHaveLength(1);
  });

  it('gives each result the input and expected output of its case, and withholds both with a sealed run\'s results', async () => {
    const datasets = new DatasetRepo(db);
    const [sealedCase] = datasets.findCases(sealedId);
    const [openCase] = datasets.findCases(openId);
    const [sealedRun, openRun] = evals.startReleaseRuns(
      { releaseId, datasetIds: [sealedId, openId], scorer: 'exact-match', startedBy: null, staleBefore: new Date(0).toISOString() }, ORG,
    )!;
    evals.addResult({ runId: sealedRun!.id, caseId: sealedCase!.id, seq: 1, passed: true, actual: '"a"', error: '', latencyMs: 1 });
    evals.addResult({ runId: openRun!.id, caseId: openCase!.id, seq: 1, passed: false, actual: 'x', error: '', latencyMs: 1 });
    evals.addResult({ runId: openRun!.id, caseId: null, seq: 2, passed: false, actual: 'y', error: '', latencyMs: 1 });

    const open = await app.inject({ method: 'GET', url: `/api/eval-runs/${openRun!.id}/results`, headers: { 'x-role': 'viewer' } });
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject([
      { seq: 1, actual: 'x', case: { inputs: '{"q":"dev"}', expected: '"b"', description: '' } },
      { seq: 2, actual: 'y', case: null },
    ]);

    const hidden = await app.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun!.id}/results`, headers: { 'x-role': 'editor' } });
    expect(hidden.statusCode).toBe(403);
    expect(hidden.body).not.toContain('held-out secret');
    const shown = await app.inject({ method: 'GET', url: `/api/eval-runs/${sealedRun!.id}/results`, headers: { 'x-role': 'admin' } });
    expect(shown.json()).toMatchObject([{ case: { inputs: SECRET_INPUT, expected: '"a"' } }]);
  });

  it('names the capability, release and dataset of each listed run, and marks a sealed dataset', async () => {
    const [sealedRun, openRun] = evals.startReleaseRuns(
      { releaseId, datasetIds: [sealedId, openId], scorer: 'exact-match', startedBy: null, staleBefore: new Date(0).toISOString() }, ORG,
    )!;
    const named = { capabilityId: 'cap-1', capabilityName: 'C', releaseVersion: 1, releaseEnvironment: 'prod' };

    const all = await app.inject({ method: 'GET', url: '/api/eval-runs', headers: { 'x-role': 'viewer' } });
    expect(all.statusCode).toBe(200);
    const listed = (all.json() as { items: Array<{ id: string }>; total: number });
    expect(listed.total).toBe(2);
    expect(listed.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sealedRun!.id, ...named, datasetName: 'Held out', datasetSealed: true }),
      expect.objectContaining({ id: openRun!.id, ...named, datasetName: 'Dev', datasetSealed: false }),
    ]));

    const ofRelease = await app.inject({ method: 'GET', url: `/api/eval-runs?releaseId=${releaseId}` });
    expect(ofRelease.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: sealedRun!.id, datasetName: 'Held out', datasetSealed: true })]));
    expect(evals.listInOrg('org-2', { page: 1, pageSize: 10 })).toEqual({ items: [], total: 0 });
    expect(evals.listForReleaseInOrg(releaseId, 'org-2')).toEqual([]);
    const [sealedCase] = new DatasetRepo(db).findCases(sealedId);
    evals.addResult({ runId: sealedRun!.id, caseId: sealedCase!.id, seq: 1, passed: true, actual: '"a"', error: '', latencyMs: 1 });
    expect(evals.findResultsWithCasesByRunIdInOrg(sealedRun!.id, ORG)).toHaveLength(1);
    expect(evals.findResultsWithCasesByRunIdInOrg(sealedRun!.id, 'org-2')).toEqual([]);
  });
});
