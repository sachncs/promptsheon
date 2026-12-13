import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { seedCapability } from './application/release-fixtures.js';
import { testOrgContext } from './helpers/org-context.js';

const MIGRATIONS = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const TRIALS = 30;

describe('calibrating a suite\'s model judge against people', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let suites: EvalSuiteRepo;
  let suiteId: string;
  const runId = 'run-judged';
  /** The judge passed even-numbered cases. */
  const judgePassed = (seq: number) => seq % 2 === 0;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS));
    seedCapability(db, 'org-1', 'cap-1');
    seedCapability(db, 'org-2', 'cap-2');
    suites = new EvalSuiteRepo(db);
    const created = suites.createInOrg({
      capabilityId: 'cap-1', repositoryId: null, name: 'Tone', description: null, passThreshold: 0.5, borderlineBand: 0, createdBy: 'api',
      initialGraders: [{ name: 'tone', kind: 'llm_rubric', weight: 1, config: { kind: 'llm_rubric', rubric: 'Polite?', model: 'claude-haiku-5-5', anchors: [] } }],
      notes: null,
    }, 'org-1')!;
    suiteId = created.suite.id;
    suites.createRun({ id: runId, suiteId, suiteVersionId: created.version.id, n: TRIALS, k: 1, startedAt: '2026-12-01T00:00:00Z' });
    for (let seq = 0; seq < TRIALS; seq++) {
      suites.addTrialResult({
        runId, seq, caseId: `case-${seq}`, passed: judgePassed(seq), weightedScore: judgePassed(seq) ? 1 : 0,
        trial: { caseId: `case-${seq}`, output: `answer ${seq}` }, graderResult: { passed: judgePassed(seq) },
      });
    }
    suites.finishRun({ id: runId, passAtK: 0.5, passHatK: 0.5, rawScore: 0.5, passed: false, borderlineCount: 0, finishedAt: '2026-12-01T00:01:00Z' });

    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      const org = request.headers['x-org'] === 'org-2' ? 'org-2' : 'org-1';
      request.orgContext = testOrgContext(org, 'editor', 'api');
      done();
    });
    registerEvalSuiteRoutes(app, { suiteRepo: suites, humanReviewRepo: new HumanReviewRepo(db), datasets: new DatasetRepo(db) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const calibration = async (org = 'org-1') => app.inject({ method: 'GET', url: `/api/eval-suites/${suiteId}/calibration`, headers: { 'x-org': org } });
  const sample = (count: number) => app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/label-sample`, payload: { count } });
  const decide = (id: string, decision: 'approve' | 'reject') => app.inject({ method: 'POST', url: `/api/human-review/${id}/decide`, payload: { decision } });

  it('samples cases once each and shows them to people without the judge\'s verdict', async () => {
    expect((await sample(25)).json()).toEqual({ queued: 25 });
    expect((await sample(25)).json()).toEqual({ queued: 5 });
    expect((await sample(5)).json()).toEqual({ queued: 0 });

    const body = (await calibration()).json() as { usesModelJudge: boolean; status: string; open: Array<Record<string, unknown>> };
    expect(body).toMatchObject({ usesModelJudge: true, status: 'insufficient', labels: 0, kappa: null, kappaFloor: 0.6, minimumLabels: 20 });
    expect(body.open).toHaveLength(TRIALS);
    expect(Object.keys(body.open[0]!).sort()).toEqual(['caseId', 'id', 'output', 'runId']);
    expect(String(body.open[0]!['output'])).toMatch(/^answer \d+$/);
  });

  it('calibrates once people agree with the judge beyond chance, and not when they do not', async () => {
    await sample(TRIALS);
    const open = (await calibration()).json().open as Array<{ id: string; caseId: string }>;
    const seqOf = (caseId: string) => Number(caseId.replace('case-', ''));
    // People agree with the judge on all but two of the first 20 cases they label.
    const first = open.slice(0, 20);
    for (const [index, review] of first.entries()) {
      const agree = index >= 2;
      const judge = judgePassed(seqOf(review.caseId));
      expect((await decide(review.id, (agree ? judge : !judge) ? 'approve' : 'reject')).statusCode).toBe(200);
    }
    const calibrated = (await calibration()).json() as { status: string; labels: number; kappa: number; open: unknown[] };
    expect(calibrated).toMatchObject({ status: 'calibrated', labels: 20 });
    expect(calibrated.kappa).toBeGreaterThanOrEqual(0.6);
    expect(calibrated.open).toHaveLength(10);

    // The remaining ten all go against the judge, dragging agreement to 20 of 30.
    for (const review of open.slice(20)) {
      await decide(review.id, judgePassed(seqOf(review.caseId)) ? 'reject' : 'approve');
    }
    expect((await calibration()).json()).toMatchObject({ status: 'miscalibrated', labels: 30 });
  });

  it('keeps a suite\'s calibration and labels inside its organization', async () => {
    expect((await calibration('org-2')).statusCode).toBe(404);
    const foreign = await app.inject({ method: 'POST', url: `/api/eval-suites/${suiteId}/runs/${runId}/label-sample`, payload: { count: 5 }, headers: { 'x-org': 'org-2' } });
    expect(foreign.statusCode).toBe(404);
  });

  it('bounds a sample to 50 cases', async () => {
    expect((await sample(51)).statusCode).toBe(422);
  });
});
