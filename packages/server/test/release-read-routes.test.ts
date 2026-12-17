import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type Database from 'better-sqlite3';
import type { Release } from '@promptsheon/shared';
import { registerReleaseRoutes } from '../src/routes/release.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { ReleaseOverlayRepo } from '../src/repos/release-overlay.js';
import { SigningKeyRepo } from '../src/repos/signing-key.js';
import { EvalRepo } from '../src/repos/eval.js';
import { MembershipRepo } from '../src/repos/org.js';
import { AuditChain } from '../src/audit/chain.js';
import { ReleaseService } from '../src/application/release-service.js';
import { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import { CanaryLiveScoreRepo } from '../src/repos/canary-live-score.js';
import { seedCapability, seedEvalRun, seedRelease } from './application/release-fixtures.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000b1';
const CAP = '00000000-0000-4000-8000-00000000ca01';
const OTHER_CAP = '00000000-0000-4000-8000-00000000cb01';
const APPROVER = 'approver-1';
const ADMIN = 'admin-1';
/** Who a request comes from unless a test names someone else. */
const DEFAULT_CALLER: TestCaller = { orgId: ORG, userId: APPROVER, role: 'approver' };
const UNKNOWN_RELEASE = '00000000-0000-4000-8000-0000000000ff';

interface AuditRow {
  userId: string;
  action: string;
  resourceId: string;
  organizationId: string | null;
  details: string;
}

describe('release read, canary-rule and auto-rollback routes', () => {
  let db: Database.Database;
  let releases: ReleaseRepo;
  let app: FastifyInstance;
  let datasetId: string;
  let otherDatasetId: string;
  let caller: TestCaller = DEFAULT_CALLER;

  /** Sends `options` as `who` (by default the organization's approver). */
  function inject(options: InjectOptions, who: Partial<TestCaller> = {}) {
    caller = { ...DEFAULT_CALLER, ...who };
    return app.inject(options);
  }

  function buildApp(withRollbackService: boolean): Promise<FastifyInstance> {
    const auditChain = new AuditChain(db);
    const manifestRepo = new ManifestRepo(db);
    return gatedRouteApp(() => caller, (instance) => registerReleaseRoutes(instance, releases, {
      manifestRepo,
      auditChain,
      overlayRepo: new ReleaseOverlayRepo(db),
      signingKeyRepo: new SigningKeyRepo(db),
      releaseService: new ReleaseService(releases, manifestRepo, auditChain, {
        voterRole: (organizationId, userId) => new MembershipRepo(db).findOrgRole(organizationId, userId),
      }),
      ...(withRollbackService
        ? { canaryRollbackService: new CanaryRollbackService(releases, new EvalRepo(db), auditChain, undefined, undefined, undefined, new CanaryLiveScoreRepo(db)) }
        : {}),
    }));
  }

  function auditEntries(action: string): AuditRow[] {
    return db.prepare(
      `SELECT user_id AS userId, action, resource_id AS resourceId, organization_id AS organizationId, details
       FROM audit_entries WHERE action = ? ORDER BY rowid`,
    ).all(action) as AuditRow[];
  }

  function stored(id: string, organizationId = ORG): Release {
    const release = releases.findByIdInOrg(id, organizationId);
    if (!release) throw new Error(`release ${id} is not stored in ${organizationId}`);
    return release;
  }

  beforeEach(async () => {
    db = buildTestDb();
    releases = new ReleaseRepo(db);
    // Audit entries name a user only when one exists; anyone else is recorded as the system actor.
    const insertUser = db.prepare(
      `INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    );
    for (const userId of [APPROVER, ADMIN]) insertUser.run(userId, `${userId}@example.test`, userId);
    datasetId = seedCapability(db, ORG, CAP).datasetId;
    otherDatasetId = seedCapability(db, OTHER_ORG, OTHER_CAP).datasetId;
    app = await buildApp(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    db.close();
  });

  describe('GET /api/releases/:id', () => {
    it('answers the organization\'s release with its stored state', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');

      const res = await inject({ method: 'GET', url: `/api/releases/${canary.id}` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: canary.id,
        capabilityId: CAP,
        capabilityVersion: 2,
        environment: 'prod',
        status: 'canary',
        canaryPercent: 10,
        manifest: JSON.stringify({ version: 2 }),
      });
    });

    it('lets every member read, viewers included', async () => {
      const release = seedRelease(db, CAP, 1, 'draft');
      const res = await inject({ method: 'GET', url: `/api/releases/${release.id}` }, { role: 'viewer' });
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe(release.id);
    });

    it('refuses a malformed id and an unknown id', async () => {
      const malformed = await inject({ method: 'GET', url: '/api/releases/not-a-uuid' });
      expect(malformed.statusCode).toBe(422);
      expect(malformed.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });

      const unknown = await inject({ method: 'GET', url: `/api/releases/${UNKNOWN_RELEASE}` });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    });

    it('hides another organization\'s release as if it did not exist', async () => {
      const foreign = seedRelease(db, OTHER_CAP, 1, 'active');

      const res = await inject({ method: 'GET', url: `/api/releases/${foreign.id}` });

      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
      expect(res.body).not.toContain(OTHER_CAP);
      const own = await inject({ method: 'GET', url: `/api/releases/${foreign.id}` }, { orgId: OTHER_ORG });
      expect(own.statusCode).toBe(200);
    });
  });

  describe('GET /api/releases/:id/transitions', () => {
    it('lists the release\'s recorded transitions oldest first', async () => {
      const release = seedRelease(db, CAP, 1, 'approved');
      // Inserted out of order: the route orders by when each transition happened.
      releases.appendTransition({ id: 't-2', releaseId: release.id, fromStatus: 'draft', toStatus: 'review', actorId: 'api', reason: 'ready', createdAt: '2026-02-01T00:00:02Z' });
      releases.appendTransition({ id: 't-1', releaseId: release.id, fromStatus: null, toStatus: 'draft', actorId: 'api', reason: 'release created', createdAt: '2026-02-01T00:00:01Z' });
      releases.appendTransition({ id: 't-3', releaseId: release.id, fromStatus: 'review', toStatus: 'approved', actorId: 'api', reason: null, createdAt: '2026-02-01T00:00:03Z' });

      const res = await inject({ method: 'GET', url: `/api/releases/${release.id}/transitions` }, { role: 'viewer' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { id: 't-1', releaseId: release.id, fromStatus: null, toStatus: 'draft', actorId: 'api', reason: 'release created', createdAt: '2026-02-01T00:00:01Z' },
        { id: 't-2', releaseId: release.id, fromStatus: 'draft', toStatus: 'review', actorId: 'api', reason: 'ready', createdAt: '2026-02-01T00:00:02Z' },
        { id: 't-3', releaseId: release.id, fromStatus: 'review', toStatus: 'approved', actorId: 'api', reason: null, createdAt: '2026-02-01T00:00:03Z' },
      ]);
    });

    it('answers an empty list for a release with no recorded transitions', async () => {
      const release = seedRelease(db, CAP, 1, 'draft');
      const res = await inject({ method: 'GET', url: `/api/releases/${release.id}/transitions` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it('does not reveal another organization\'s release history', async () => {
      const foreign = seedRelease(db, OTHER_CAP, 1, 'active');
      releases.appendTransition({ id: 't-foreign', releaseId: foreign.id, fromStatus: null, toStatus: 'draft', actorId: 'api', reason: 'secret plan', createdAt: '2026-02-01T00:00:00Z' });

      const res = await inject({ method: 'GET', url: `/api/releases/${foreign.id}/transitions` });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });
      expect(res.body).not.toContain('secret plan');
    });

    it('refuses a malformed id and an unknown release', async () => {
      const malformed = await inject({ method: 'GET', url: '/api/releases/42/transitions' });
      expect(malformed.statusCode).toBe(422);
      expect(malformed.json().error.code).toBe('VALIDATION_ERROR');
      const unknown = await inject({ method: 'GET', url: `/api/releases/${UNKNOWN_RELEASE}/transitions` });
      expect(unknown.statusCode).toBe(404);
    });
  });

  describe('PUT /api/releases/:id/canary-rule', () => {
    const put = (id: string, payload: Record<string, unknown>, who: Partial<TestCaller> = {}) =>
      inject({ method: 'PUT', url: `/api/releases/${id}/canary-rule`, payload }, who);

    it('stores the whole rule (share, window, segment and live sample rate) and audits it under the caller', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      const rule = { percent: 25, segmentExpr: 'header.x-segment-cohort == "beta"', windowSeconds: 300, liveSampleRate: 0.25 };

      const res = await put(canary.id, rule);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: canary.id, status: 'canary', canaryPercent: 25, canaryWindowSeconds: 300, canarySegmentExpr: rule.segmentExpr, canaryLiveSampleRate: 0.25 });
      expect(stored(canary.id)).toMatchObject({ canaryPercent: 25, canaryWindowSeconds: 300, canarySegmentExpr: rule.segmentExpr, canaryLiveSampleRate: 0.25 });
      const entries = auditEntries('release.canary_rule');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ userId: APPROVER, resourceId: canary.id, organizationId: ORG });
      expect(JSON.parse(entries[0]!.details)).toEqual({ releaseId: canary.id, rule });
    });

    it('replaces the rule whole: a window, segment or sample rate left out is cleared, and so is one sent as null', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      await put(canary.id, { percent: 25, segmentExpr: 'user == "a"', windowSeconds: 300, liveSampleRate: 0.5 });

      expect((await put(canary.id, { percent: 30 })).statusCode).toBe(200);
      expect(stored(canary.id)).toMatchObject({ canaryPercent: 30, canaryWindowSeconds: null, canarySegmentExpr: null, canaryLiveSampleRate: null });
      await put(canary.id, { percent: 25, segmentExpr: 'user == "a"', windowSeconds: 300 });
      expect((await put(canary.id, { percent: 30, segmentExpr: null, windowSeconds: null })).statusCode).toBe(200);
      expect(stored(canary.id)).toMatchObject({ canaryWindowSeconds: null, canarySegmentExpr: null });
      expect(JSON.parse(auditEntries('release.canary_rule').at(-1)!.details)).toEqual({
        releaseId: canary.id, rule: { percent: 30, windowSeconds: null, segmentExpr: null, liveSampleRate: null },
      });
    });

    it('refuses a segment expression that does not parse, saying what is wrong and where', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');

      const res = await put(canary.id, { percent: 10, segmentExpr: 'user == "a" or header.authorization == "x"' });

      expect(res.statusCode).toBe(422);
      expect(res.json().error.issues).toEqual([expect.objectContaining({
        path: ['segmentExpr'],
        message: 'invalid segment expression: only lowercase request headers named x-segment-... (at most 64 characters) may be matched, e.g. header.x-segment-cohort (at character 16)',
      })]);
      expect(stored(canary.id)).toMatchObject({ canaryPercent: 10, canarySegmentExpr: null });
      expect(auditEntries('release.canary_rule')).toEqual([]);
    });

    it('also applies to an active release, the other state that serves traffic', async () => {
      const active = seedRelease(db, CAP, 1, 'active');
      const res = await put(active.id, { percent: 100 });
      expect(res.statusCode).toBe(200);
      expect(stored(active.id).canaryPercent).toBe(100);
    });

    it('accepts the bounds themselves: 0 and 100 percent, a 1 second and a thirty day window', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      expect((await put(canary.id, { percent: 0, windowSeconds: 1 })).statusCode).toBe(200);
      expect(stored(canary.id)).toMatchObject({ canaryPercent: 0, canaryWindowSeconds: 1 });
      expect((await put(canary.id, { percent: 100, windowSeconds: 2_592_000 })).statusCode).toBe(200);
      expect(stored(canary.id)).toMatchObject({ canaryPercent: 100, canaryWindowSeconds: 2_592_000 });
    });

    it.each([
      ['a percent below 0', { percent: -1 }],
      ['a percent above 100', { percent: 101 }],
      ['a fractional percent', { percent: 12.5 }],
      ['a percent sent as a string', { percent: '10' }],
      ['no percent', { windowSeconds: 60 }],
      ['a negative window', { percent: 10, windowSeconds: -1 }],
      ['a zero window, which could hold no evidence', { percent: 10, windowSeconds: 0 }],
      ['a window over thirty days', { percent: 10, windowSeconds: 2_592_001 }],
      ['a fractional window', { percent: 10, windowSeconds: 1.5 }],
      ['a non-string segment expression', { percent: 10, segmentExpr: 7 }],
      ['an empty segment expression', { percent: 10, segmentExpr: '' }],
      ['an unknown segment attribute', { percent: 10, segmentExpr: 'tenant == "beta"' }],
    ])('refuses %s and leaves the release untouched', async (_label, payload) => {
      const canary = seedRelease(db, CAP, 2, 'canary');

      const res = await put(canary.id, payload);

      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Request validation failed' });
      expect(stored(canary.id).canaryPercent).toBe(10);
      expect(auditEntries('release.canary_rule')).toEqual([]);
    });

    it.each(['draft', 'review', 'approved', 'rolled_back'] as const)('refuses a %s release, which has no traffic to split', async (status) => {
      const release = seedRelease(db, CAP, 3, status);

      const res = await put(release.id, { percent: 50 });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'INVALID_CANARY_STATE', message: 'only canary or active releases can receive traffic' } });
      expect(stored(release.id).canaryPercent).toBe(0);
      expect(auditEntries('release.canary_rule')).toEqual([]);
    });

    it.each([
      ['canary-rule', 'release.canary_rule'],
      ['canary', 'release.canary'],
    ])('answers PUT /%s with the state refusal when the release stops serving between the lookup and the write', async (route, action) => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      // The route's lookup sees the canary; by the time the write runs it has been rolled back.
      const seen = stored(canary.id);
      db.prepare(`UPDATE releases SET status = 'rolled_back' WHERE id = ?`).run(canary.id);
      vi.spyOn(releases, 'findByIdInOrg').mockReturnValueOnce(seen);

      const res = await inject({ method: 'PUT', url: `/api/releases/${canary.id}/${route}`, payload: { percent: 60 } });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: 'INVALID_CANARY_STATE', message: 'only canary or active releases can receive traffic' } });
      expect(stored(canary.id)).toMatchObject({ status: 'rolled_back', canaryPercent: 10 });
      expect(auditEntries(action)).toEqual([]);
    });

    it('leaves the traffic share to approvers and admins', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      for (const role of ['viewer', 'editor'] as const) {
        const refused = await put(canary.id, { percent: 90 }, { role });
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.code).toBe('INSUFFICIENT_ROLE');
      }
      expect(stored(canary.id).canaryPercent).toBe(10);
      expect((await put(canary.id, { percent: 30 }, { role: 'admin', userId: ADMIN })).statusCode).toBe(200);
      expect(stored(canary.id).canaryPercent).toBe(30);
      expect(auditEntries('release.canary_rule').map((entry) => entry.userId)).toEqual([ADMIN]);
    });

    it('cannot reach another organization\'s canary', async () => {
      const foreign = seedRelease(db, OTHER_CAP, 2, 'canary');

      const res = await put(foreign.id, { percent: 100 });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });
      expect(stored(foreign.id, OTHER_ORG).canaryPercent).toBe(10);
      expect(auditEntries('release.canary_rule')).toEqual([]);
    });

    it('refuses a malformed id and an unknown release', async () => {
      expect((await put('nope', { percent: 5 })).statusCode).toBe(422);
      expect((await put(UNKNOWN_RELEASE, { percent: 5 })).statusCode).toBe(404);
    });
  });

  describe('POST /api/releases/:id/auto-rollback', () => {
    const assess = (id: string, who: Partial<TestCaller> = {}) =>
      inject({ method: 'POST', url: `/api/releases/${id}/auto-rollback`, payload: {} }, who);

    it('rolls a failing canary back to the active release, records both transitions and audits it under the caller', async () => {
      const stable = seedRelease(db, CAP, 1, 'active');
      const canary = seedRelease(db, CAP, 2, 'canary');
      seedEvalRun(db, { id: 'eval-failed', releaseId: canary.id, datasetId, status: 'failed', score: 0.2, startedAt: '2026-02-01T00:00:00Z' });

      const res = await assess(canary.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        action: 'rolled_back',
        reason: 'evaluation quality regression exceeded the configured floor',
        releaseId: canary.id,
        targetReleaseId: stable.id,
        evaluationId: 'eval-failed',
      });
      expect(stored(canary.id)).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
      expect(stored(stable.id).status).toBe('active');
      expect(releases.listTransitions(canary.id)).toEqual([
        expect.objectContaining({ fromStatus: 'canary', toStatus: 'rolled_back', actorId: 'api', reason: expect.stringContaining(`automatic rollback by ${APPROVER}`) }),
      ]);
      const entries = auditEntries('release.auto_rollback');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ userId: APPROVER, resourceId: canary.id, organizationId: ORG });
      expect(JSON.parse(entries[0]!.details)).toMatchObject({ releaseId: canary.id, targetReleaseId: stable.id, evaluationId: 'eval-failed', score: 0.2 });

      const history = await inject({ method: 'GET', url: `/api/releases/${canary.id}/transitions` });
      expect(history.json()).toEqual([expect.objectContaining({ fromStatus: 'canary', toStatus: 'rolled_back' })]);
    });

    it('cuts a failing canary that has no active release to fall back to', async () => {
      const canary = seedRelease(db, CAP, 2, 'canary');
      seedEvalRun(db, { id: 'eval-failed', releaseId: canary.id, datasetId, status: 'failed', score: 0.1, startedAt: '2026-02-01T00:00:00Z' });

      const res = await assess(canary.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ action: 'rolled_back', releaseId: canary.id, reason: expect.stringContaining('no active release to restore') });
      expect(res.json()).not.toHaveProperty('targetReleaseId');
      expect(stored(canary.id)).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
      expect(auditEntries('release.auto_rollback')).toHaveLength(1);
    });

    it('leaves a healthy canary serving and audits nothing', async () => {
      seedRelease(db, CAP, 1, 'active');
      const canary = seedRelease(db, CAP, 2, 'canary');
      seedEvalRun(db, { id: 'eval-passed', releaseId: canary.id, datasetId, status: 'passed', score: 0.95, startedAt: '2026-02-01T00:00:00Z' });

      const res = await assess(canary.id);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ action: 'no_action', releaseId: canary.id, evaluationId: 'eval-passed' });
      expect(stored(canary.id)).toMatchObject({ status: 'canary', canaryPercent: 10 });
      expect(auditEntries('release.auto_rollback')).toEqual([]);
    });

    it('takes no action on a release that is not serving, however its evaluation went', async () => {
      const draft = seedRelease(db, CAP, 3, 'draft');
      seedEvalRun(db, { id: 'eval-failed', releaseId: draft.id, datasetId, status: 'failed', score: 0, startedAt: '2026-02-01T00:00:00Z' });

      const res = await assess(draft.id);

      expect(res.json()).toEqual({ action: 'no_action', reason: 'release is draft', releaseId: draft.id });
      expect(stored(draft.id).status).toBe('draft');
    });

    it('cannot roll back another organization\'s failing canary', async () => {
      seedRelease(db, OTHER_CAP, 1, 'active');
      const foreign = seedRelease(db, OTHER_CAP, 2, 'canary');
      seedEvalRun(db, { id: 'eval-foreign', releaseId: foreign.id, datasetId: otherDatasetId, status: 'failed', score: 0.1, startedAt: '2026-02-01T00:00:00Z' });

      const res = await assess(foreign.id);

      // Answered exactly as an unknown release, so the route does not reveal that it exists.
      const unknown = await assess(UNKNOWN_RELEASE);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual(res.json());
      expect(stored(foreign.id, OTHER_ORG).status).toBe('canary');
      expect(auditEntries('release.auto_rollback')).toEqual([]);
    });

    it('leaves rollback to approvers and admins', async () => {
      seedRelease(db, CAP, 1, 'active');
      const canary = seedRelease(db, CAP, 2, 'canary');
      seedEvalRun(db, { id: 'eval-failed', releaseId: canary.id, datasetId, status: 'failed', score: 0.2, startedAt: '2026-02-01T00:00:00Z' });

      for (const role of ['viewer', 'editor'] as const) {
        const refused = await assess(canary.id, { role });
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error.code).toBe('INSUFFICIENT_ROLE');
      }
      expect(stored(canary.id).status).toBe('canary');

      const admitted = await assess(canary.id, { role: 'admin', userId: ADMIN });
      expect(admitted.json().action).toBe('rolled_back');
      expect(auditEntries('release.auto_rollback').map((entry) => entry.userId)).toEqual([ADMIN]);
    });

    it('refuses a malformed id and answers 404 for an unknown release', async () => {
      const res = await assess('not-a-uuid');
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      const unknown = await assess(UNKNOWN_RELEASE);
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });
    });

    it('answers 503 when automatic rollback is not configured', async () => {
      await app.close();
      app = await buildApp(false);
      const canary = seedRelease(db, CAP, 2, 'canary');

      const res = await assess(canary.id);

      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: { code: 'UNAVAILABLE', message: 'automatic rollback is not configured' } });
    });
  });

  describe('GET /api/releases/:id/canary-live', () => {
    const read = (id: string, who: Partial<TestCaller> = {}) => inject({ method: 'GET', url: `/api/releases/${id}/canary-live` }, who);

    it('answers every member with the canary\'s live-traffic comparison and its sample rate', async () => {
      const stable = seedRelease(db, CAP, 1, 'active');
      const canary = seedRelease(db, CAP, 2, 'canary');
      const scores = new CanaryLiveScoreRepo(db);
      for (const [arm, outcome, count] of [['stable', 'pass', 12], ['canary', 'pass', 3], ['canary', 'unscored', 2]] as const) {
        for (let index = 0; index < count; index++) {
          scores.record({ organizationId: ORG, canaryReleaseId: canary.id, releaseId: arm === 'canary' ? canary.id : stable.id, arm, executionJobId: crypto.randomUUID(),
            scorer: 'deterministic', outcome, reason: '', costUsd: 0, scoredAt: new Date().toISOString() });
        }
      }

      const res = await read(canary.id, { role: 'viewer', userId: 'viewer-1' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        canaryReleaseId: canary.id, sampleRate: 0.05, windowSeconds: null, decision: 'continue',
        canary: { scored: 3, passed: 3, unscored: 2 }, stable: { scored: 12, passed: 12 },
      });
    });

    it('answers another organization\'s release as an unknown one, and 503 when live scoring is not configured', async () => {
      const foreign = seedRelease(db, OTHER_CAP, 2, 'canary');
      expect((await read(foreign.id)).statusCode).toBe(404);
      expect((await read(UNKNOWN_RELEASE)).json()).toEqual({ error: { code: 'NOT_FOUND', message: 'release not found' } });

      await app.close();
      app = await buildApp(false);
      const canary = seedRelease(db, CAP, 2, 'canary');
      expect((await read(canary.id)).json()).toEqual({ error: { code: 'UNAVAILABLE', message: 'live-traffic scoring is not configured' } });
    });
  });
});
