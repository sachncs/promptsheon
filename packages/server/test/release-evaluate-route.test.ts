import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory, type EvalRun, type OrgRole } from '@promptsheon/shared';
import { fileURLToPath } from 'node:url';
import { ReleaseEvaluationRunner, type ReleaseEvaluationStart } from '../src/application/release-evaluation-runner.js';
import { ReleaseService } from '../src/application/release-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalRepo } from '../src/repos/eval.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { registerReleaseRoutes, type ReleaseEvaluationStarter } from '../src/routes/release.js';
import { seedCapability, seedRelease } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));

describe('POST /api/releases/:id/evaluate', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let releaseId: string;

  /** Builds the routes for a member of `role`; the warnings and errors it logs are kept in `logs`, when given. */
  const build = async (role: OrgRole, starter: ReleaseEvaluationStarter | undefined, logs?: Array<Record<string, unknown>>) => {
    app = Fastify(logs ? { logger: { level: 'warn', stream: { write: (line: string) => { logs.push(JSON.parse(line) as Record<string, unknown>); } } } } : {});
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1', role);
      done();
    });
    const repo = new ReleaseRepo(db);
    registerReleaseRoutes(app, repo, {
      manifestRepo: new ManifestRepo(db),
      auditChain: new AuditChain(db),
      overlayRepo: new ReleaseOverlayRepo(db),
      signingKeyRepo: new SigningKeyRepo(db),
      releaseService: new ReleaseService(repo, new ManifestRepo(db), new AuditChain(db), { voterRole: (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId) }),
      ...(starter ? { releaseEvaluations: starter } : {}),
    });
    await app.ready();
  };
  const evaluate = (id = releaseId) => app.inject({ method: 'POST', url: `/api/releases/${id}/evaluate` });

  /** The production runner over the real stores; its executor and scorer are never reached by these requests. */
  const runner = () => new ReleaseEvaluationRunner({
    findReleaseInOrg: (id, organizationId) => new ReleaseRepo(db).findByIdInOrg(id, organizationId),
    findDatasetsForCapabilityInOrg: (capabilityId, organizationId) => new DatasetRepo(db).findByCapabilityIdInOrg(capabilityId, organizationId),
    findCases: (datasetId) => new DatasetRepo(db).findCases(datasetId),
    startReleaseRuns: (data, organizationId) => new EvalRepo(db).startReleaseRuns(data, organizationId),
    updateRun: (id, data) => new EvalRepo(db).updateRun(id, data),
    addResult: (data) => new EvalRepo(db).addResult(data),
    endRuns: (ids, status, error) => new EvalRepo(db).endRuns(ids, status, error),
    heartbeatRuns: (ids) => new EvalRepo(db).heartbeatRuns(ids),
  }, () => ({ listEvaluators: () => ['deterministic'], runEval: async () => { throw new Error('not reached'); } }), {
    execute: async () => { throw new Error('not reached'); },
  });

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    seedCapability(db, 'org-1', 'cap-1');
    releaseId = seedRelease(db, 'cap-1', 1, 'approved').id;
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('starts the evaluation in the background and answers 202', async () => {
    const started: string[] = [];
    await build('editor', { start: async (id): Promise<ReleaseEvaluationStart> => { started.push(id); return { kind: 'started', runs: [], done: Promise.resolve({ kind: 'completed', runs: [], costUsd: 0 }) }; } });
    const response = await evaluate();
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ releaseId, status: 'started', runs: [] });
    expect(started).toEqual([releaseId]);
  });

  it('answers, and logs, why it started afresh when the interrupted evaluation could not be continued', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const freshStartReason = 'the capability\'s datasets changed since it started';
    await build('editor', { start: async (): Promise<ReleaseEvaluationStart> => ({ kind: 'started', runs: [], freshStartReason, done: Promise.resolve({ kind: 'completed', runs: [], costUsd: 0 }) }) }, logs);
    const response = await evaluate();
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ releaseId, status: 'started', runs: [], freshStartReason });
    expect(logs).toEqual([expect.objectContaining({ releaseId, freshStartReason, msg: expect.stringMatching(/started afresh/) })]);
  });

  it('answers 409 while the release is already being evaluated', async () => {
    await build('admin', { start: async () => ({ kind: 'already_running' }) });
    expect((await evaluate()).statusCode).toBe(409);
  });

  it('answers 409, naming how each run ended, when another request continued the evaluation to its end first', async () => {
    const ended: EvalRun = {
      id: 'run-1', releaseId, datasetId: 'dataset-1', source: 'release', scorer: 'deterministic', score: 1, passed: 1, failed: 0, total: 1,
      status: 'passed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', startedBy: 'u-winner', error: null,
    };
    await build('admin', { start: async (): Promise<ReleaseEvaluationStart> => ({ kind: 'already_ended', runs: [ended] }) });
    const response = await evaluate();
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: { code: 'EVALUATION_ENDED', message: expect.stringMatching(/already ended \(run run-1 on dataset dataset-1 passed\)/) } });
  });

  it('answers 422 for a release whose capability datasets have no cases, before running anything', async () => {
    await build('admin', runner());
    const response = await evaluate();
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'EVALUATION_MISCONFIGURED' } });
    expect(new EvalRepo(db).findRunsByReleaseIdInOrg(releaseId, 'org-1')).toEqual([]);
  });

  it('refuses members who may not spend on an evaluation, and releases of another organization', async () => {
    await build('viewer', { start: () => { throw new Error('not reached'); } });
    expect((await evaluate()).statusCode).toBe(403);
    await app.close();
    await build('admin', { start: () => { throw new Error('not reached'); } });
    expect((await evaluate('00000000-0000-4000-8000-0000000000ff')).statusCode).toBe(404);
  });

  it('answers 503 when evaluation is not configured', async () => {
    await build('admin', undefined);
    expect((await evaluate()).statusCode).toBe(503);
  });
});
