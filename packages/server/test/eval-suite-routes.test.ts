import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { fileURLToPath } from 'node:url';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';
import { EvalSuiteService } from '../src/application/eval-suite-service.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = '00000000-0000-4000-8000-000000000001';
const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));

describe('eval suite routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    const suiteRepo = new EvalSuiteRepo(db);
    const humanReviewRepo = new HumanReviewRepo(db);
    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext(ORG, 'admin');
      done();
    });
    registerEvalSuiteRoutes(app, {
      suiteRepo,
      humanReviewRepo,
      datasets: new DatasetRepo(db),
      suiteExecution: new EvalSuiteService(suiteRepo, { create: (specs) => new GraderRunner(specs) }, humanReviewRepo, suiteRepo),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('fails the gate of a repository with no suites, since it has nothing to pass', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/repos/repo-without-suites/eval-gate', payload: { trials: [{ caseId: 'c1', output: 'ok' }] } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: false, score: 0, suites: [] });
  });

  it('rejects a run whose n is not its number of trials, or whose k exceeds them', async () => {
    const trials = [{ caseId: 'c1', output: 'ok' }, { caseId: 'c2', output: 'ok' }];
    for (const body of [{ n: 5, trials }, { k: 3, trials }]) {
      const response = await app.inject({ method: 'POST', url: '/api/eval-suites/s1/run', payload: body });
      expect(response.statusCode).toBe(422);
    }
    // Within bounds, the run reaches the suite lookup, which this organization does not have.
    const fitting = await app.inject({ method: 'POST', url: '/api/eval-suites/s1/run', payload: { n: 2, k: 2, trials } });
    expect(fitting.statusCode).toBe(404);
  });

  it('accepts a trajectory grader and rejects one with an unknown order mode', async () => {
    const suite = (order: string) => ({
      capabilityId: 'cap-not-in-this-org',
      name: 'Path',
      initialGraders: [{ name: 'path', kind: 'trajectory_match', weight: 1, config: { kind: 'trajectory_match', expected: ['search'], order, forbidden: ['refund'], maxSteps: 4 } }],
    });
    const invalid = await app.inject({ method: 'POST', url: '/api/eval-suites', payload: suite('sideways') });
    expect(invalid.statusCode).toBe(422);
    // A valid grader gets past validation to the capability lookup, which this organization fails.
    const valid = await app.inject({ method: 'POST', url: '/api/eval-suites', payload: suite('in_order') });
    expect(valid.statusCode).not.toBe(422);
  });
});
