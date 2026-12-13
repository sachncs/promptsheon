import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';
import { EvalSuiteService } from '../src/application/eval-suite-service.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { EvalSuiteRepo, HumanReviewRepo } from '../src/repos/eval-suite.js';
import { registerEvalSuiteRoutes } from '../src/routes/eval-suite.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

/**
 * Behaviour of the suite list and detail routes and of the human-review
 * queue: tenant scoping, the access matrix's role rule, validation, and that
 * the trials of a run on a sealed (held-out) dataset never reach the queue
 * every member reads.
 */
describe('eval suite read routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let suites: EvalSuiteRepo;
  let reviews: HumanReviewRepo;
  let datasets: DatasetRepo;
  let ours: SeededOrg;
  let theirs: SeededOrg;

  const suite = (org: SeededOrg, name: string) => suites.createInOrg({
    capabilityId: org.capabilityId,
    repositoryId: null,
    name,
    description: `${name} checks`,
    passThreshold: 0.9,
    borderlineBand: 0.05,
    createdBy: 'author-1',
    initialGraders: [{ name: 'exact', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '^ok$', field: 'output' } }],
    notes: null,
  }, org.orgId)!;

  /** A completed run of `suiteId`, on `datasetId`'s cases when given, with one graded trial of `caseId`. */
  const completedRun = (suiteId: string, versionId: string, caseId: string, datasetId: string | null): string => {
    const id = `run-${randomUUID()}`;
    const startedAt = new Date().toISOString();
    suites.createRun({ id, suiteId, suiteVersionId: versionId, n: 1, k: 1, startedAt, ...(datasetId ? { subject: { hash: 'subject-hash', datasetId } } : {}) });
    suites.addTrialResult({ runId: id, seq: 0, caseId, passed: true, weightedScore: 1, trial: { caseId, output: `output of ${caseId}` }, graderResult: {} });
    suites.finishRun({ id, passAtK: 1, passHatK: 1, rawScore: 1, passed: true, borderlineCount: 0, finishedAt: startedAt });
    return id;
  };

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    // Suites name their author, who must be a user.
    db.prepare("INSERT INTO users (id, email, name, org_id, created_at, updated_at) VALUES ('author-1', 'author@example.test', 'Author', ?, '2026-01-01', '2026-01-01')").run(ours.orgId);
    suites = new EvalSuiteRepo(db);
    reviews = new HumanReviewRepo(db);
    datasets = new DatasetRepo(db);
    app = await memberApp((instance) => registerEvalSuiteRoutes(instance, {
      suiteRepo: suites,
      humanReviewRepo: reviews,
      datasets,
      suiteExecution: new EvalSuiteService(suites, { create: (specs) => new GraderRunner(specs) }, reviews, suites),
    }));
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /api/eval-suites', () => {
    it('lists the organization\'s suites to any member, without another organization\'s', async () => {
      const first = suite(ours, 'Accuracy');
      const second = suite(ours, 'Tone');
      const foreign = suite(theirs, 'Their suite');

      const response = await app.inject({ method: 'GET', url: '/api/eval-suites', headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      const listed = response.json<Array<{ id: string; capabilityId: string; currentVersion: number }>>();
      expect(listed.map((item) => item.id).sort()).toEqual([first.suite.id, second.suite.id].sort());
      expect(listed.every((item) => item.capabilityId === ours.capabilityId && item.currentVersion === 1)).toBe(true);
      expect(response.body).not.toContain(foreign.suite.id);
    });

    it('filters by capability, and lists nothing for another organization\'s capability', async () => {
      const ourSuite = suite(ours, 'Accuracy');
      suite(theirs, 'Their suite');

      const filtered = await app.inject({ method: 'GET', url: `/api/eval-suites?capabilityId=${ours.capabilityId}`, headers: asMember(ours.orgId, 'viewer') });
      const foreign = await app.inject({ method: 'GET', url: `/api/eval-suites?capabilityId=${theirs.capabilityId}`, headers: asMember(ours.orgId, 'admin') });

      expect(filtered.json()).toEqual([expect.objectContaining({ id: ourSuite.suite.id })]);
      expect(foreign.statusCode).toBe(200);
      expect(foreign.json()).toEqual([]);
    });

    it('rejects an empty capability id', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/eval-suites?capabilityId=', headers: asMember(ours.orgId, 'viewer') });
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
    });

    it('refuses a caller with no organization context', async () => {
      suite(ours, 'Accuracy');
      const response = await app.inject({ method: 'GET', url: '/api/eval-suites' });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('MISSING_ORG_CONTEXT');
    });
  });

  describe('GET /api/eval-suites/:id', () => {
    it('returns the suite with its version history', async () => {
      const created = suite(ours, 'Accuracy');

      const response = await app.inject({ method: 'GET', url: `/api/eval-suites/${created.suite.id}`, headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        suite: expect.objectContaining({ id: created.suite.id, name: 'Accuracy', passThreshold: 0.9, currentVersion: 1 }),
        versions: [expect.objectContaining({
          id: created.version.id,
          suiteId: created.suite.id,
          version: 1,
          graderConfig: [expect.objectContaining({ name: 'exact', kind: 'regex_match', weight: 1 })],
        })],
      });
    });

    it('answers 404 for an unknown suite and for another organization\'s suite alike', async () => {
      const foreign = suite(theirs, 'Their suite');
      for (const id of [foreign.suite.id, 'no-such-suite']) {
        const response = await app.inject({ method: 'GET', url: `/api/eval-suites/${id}`, headers: asMember(ours.orgId, 'admin') });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
      }
    });
  });

  describe('GET /api/human-review', () => {
    it('lists the organization\'s open reviews to any member, oldest first, without decided or foreign ones', async () => {
      const ourSuite = suite(ours, 'Accuracy');
      const theirSuite = suite(theirs, 'Their suite');
      const runId = completedRun(ourSuite.suite.id, ourSuite.version.id, 'case-1', null);
      const open = reviews.enqueue('case-1', ourSuite.suite.id, runId)!;
      const decided = reviews.enqueue('case-2', ourSuite.suite.id, runId)!;
      reviews.decideInOrg(decided.id, ours.orgId, 'author-1', 'approve', null);
      const foreign = reviews.enqueue('case-x', theirSuite.suite.id, null)!;

      const response = await app.inject({ method: 'GET', url: '/api/human-review', headers: asMember(ours.orgId, 'viewer') });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([expect.objectContaining({ id: open.id, case_id: 'case-1', suite_id: ourSuite.suite.id, suite_run_id: runId, decided_at: null })]);
      expect(response.body).not.toContain(foreign.id);
      expect(response.body).not.toContain(decided.id);
    });

    it('never lists the trials of a run on a sealed dataset, even ones queued before sealed runs were kept out', async () => {
      const ourSuite = suite(ours, 'Accuracy');
      const sealed = datasets.createInOrg({ capabilityId: ours.capabilityId, name: 'Held out', sealed: true }, ours.orgId)!;
      const visible = datasets.createInOrg({ capabilityId: ours.capabilityId, name: 'Open', sealed: false }, ours.orgId)!;
      const sealedRun = completedRun(ourSuite.suite.id, ourSuite.version.id, 'held-out-case', sealed.id);
      const openRun = completedRun(ourSuite.suite.id, ourSuite.version.id, 'open-case', visible.id);

      // The queue refuses a sealed run's trial outright...
      expect(reviews.enqueue('held-out-case', ourSuite.suite.id, sealedRun)).toBeNull();
      // ...but a row queued before it did (commit 0f58867f) is still in the table.
      db.prepare("INSERT INTO human_review_queue (id, case_id, suite_id, suite_run_id, submitted_at) VALUES ('legacy-review', 'held-out-case', ?, ?, '2026-01-01T00:00:00.000Z')")
        .run(ourSuite.suite.id, sealedRun);
      const openReview = reviews.enqueue('open-case', ourSuite.suite.id, openRun)!;

      for (const role of ['viewer', 'editor', 'approver', 'admin'] as const) {
        const response = await app.inject({ method: 'GET', url: '/api/human-review', headers: asMember(ours.orgId, role) });
        expect(response.statusCode).toBe(200);
        expect(response.json(), role).toEqual([expect.objectContaining({ id: openReview.id })]);
        expect(response.body).not.toContain('held-out-case');
      }

      // The suite's labelling queue reads the same rows, with each trial's output.
      const calibration = await app.inject({ method: 'GET', url: `/api/eval-suites/${ourSuite.suite.id}/calibration`, headers: asMember(ours.orgId, 'viewer') });
      expect(calibration.statusCode).toBe(200);
      expect(calibration.json().open).toEqual([{ id: openReview.id, caseId: 'open-case', runId: openRun, output: 'output of open-case' }]);
      expect(calibration.body).not.toContain('held-out-case');
    });

    it('keeps a run\'s trials out once its dataset is gone, since it may have been sealed', async () => {
      const ourSuite = suite(ours, 'Accuracy');
      const gone = datasets.createInOrg({ capabilityId: ours.capabilityId, name: 'Deleted', sealed: false }, ours.orgId)!;
      const runId = completedRun(ourSuite.suite.id, ourSuite.version.id, 'orphan-case', gone.id);
      reviews.enqueue('orphan-case', ourSuite.suite.id, runId);
      db.prepare('DELETE FROM datasets WHERE id = ?').run(gone.id);

      const response = await app.inject({ method: 'GET', url: '/api/human-review', headers: asMember(ours.orgId, 'viewer') });

      expect(response.json()).toEqual([]);
    });

    it('refuses a caller with no organization context', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/human-review' });
      expect(response.statusCode).toBe(401);
    });
  });
});
