import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CasStore, type MutationProposal, type MutationProposalStatus } from '@promptsheon/shared';
import { registerMutationProposalRoutes } from '../src/routes/mutation-proposals.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { EvalSuiteRepo } from '../src/repos/eval-suite.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { AuditChain } from '../src/audit/chain.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { MutationEvaluationService } from '../src/application/mutation-evaluation-service.js';
import { MutationPromotionService } from '../src/application/mutation-promotion-service.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const EDITOR = 'user-editor';
/** Who a request comes from unless a test names someone else. */
const DEFAULT_CALLER: TestCaller = { orgId: ORG, userId: EDITOR, role: 'editor' };

describe('mutation proposal read routes', () => {
  let db: Database.Database;
  let casDir: string;
  let proposals: MutationProposalRepo;
  let app: FastifyInstance;
  let caller: TestCaller = DEFAULT_CALLER;

  /** Sends `options` as `who` (by default the organization's editor). */
  function inject(options: InjectOptions, who: Partial<TestCaller> = {}) {
    caller = { ...DEFAULT_CALLER, ...who };
    return app.inject(options);
  }

  beforeEach(async () => {
    db = buildTestDb();
    casDir = await mkdtemp(join(tmpdir(), 'mutation-proposal-read-'));
    proposals = new MutationProposalRepo(db);
    const audit = new AuditChain(db);
    app = await gatedRouteApp(() => caller, (instance) => registerMutationProposalRoutes(instance, {
      mutationProposalRepo: proposals,
      promotionService: new MutationPromotionService(proposals, new CasStore(casDir), new ManifestRepo(db), new ReleaseRepo(db)),
      evaluationService: new MutationEvaluationService(proposals, new EvalSuiteRepo(db)),
      decisions: new AutonomyGovernor({ store: new DecisionStore(db), audit }),
    }));
  });

  afterEach(async () => {
    await app.close();
    db.close();
    await rm(casDir, { recursive: true, force: true });
  });

  /** Files a proposal directly and pins when it was made and its status, so ordering and filters are exact. */
  function file(organizationId: string, sourceHash: string, createdAt: string, status: MutationProposalStatus = 'proposed'): MutationProposal {
    const proposal = proposals.create({
      organizationId,
      sourceHash,
      mutationKind: 'prompt',
      changes: { createdAt },
      rationale: 'tighten the instructions',
      expectedOutcome: 'fewer refusals',
      authorType: 'system',
      authorId: 'goal-evolver',
      risk: 'low',
      confidence: 0.7,
    });
    db.prepare('UPDATE mutation_proposals SET created_at = ?, status = ? WHERE id = ?').run(createdAt, status, proposal.id);
    const stored = proposals.findInOrg(proposal.id, organizationId);
    if (!stored) throw new Error('filed proposal was not stored');
    return stored;
  }

  const ids = (body: unknown): string[] => (body as MutationProposal[]).map((proposal) => proposal.id);
  const list = (query = '', who: Partial<TestCaller> = {}) =>
    inject({ method: 'GET', url: `/api/mutation-proposals${query}` }, who);

  describe('GET /api/mutation-proposals', () => {
    it('lists the organization\'s proposals newest first and filters by status and source', async () => {
      const oldest = file(ORG, 'hash-1', '2026-02-01T00:00:00Z');
      const rejected = file(ORG, 'hash-1', '2026-02-02T00:00:00Z', 'rejected');
      const newest = file(ORG, 'hash-2', '2026-02-03T00:00:00Z');

      const all = await list();
      expect(all.statusCode).toBe(200);
      expect(ids(all.json())).toEqual([newest.id, rejected.id, oldest.id]);
      expect(ids((await list('?status=proposed')).json())).toEqual([newest.id, oldest.id]);
      expect(ids((await list('?status=rejected')).json())).toEqual([rejected.id]);
      expect(ids((await list('?sourceHash=hash-1')).json())).toEqual([rejected.id, oldest.id]);
      expect(ids((await list('?status=proposed&sourceHash=hash-1')).json())).toEqual([oldest.id]);
      expect((await list('?status=approved')).json()).toEqual([]);
    });

    it('never lists another organization\'s proposals, even for the same source', async () => {
      const mine = file(ORG, 'shared-hash', '2026-02-01T00:00:00Z');
      const theirs = file(OTHER_ORG, 'shared-hash', '2026-02-02T00:00:00Z');

      expect(ids((await list('?sourceHash=shared-hash')).json())).toEqual([mine.id]);
      expect(ids((await list('', { orgId: OTHER_ORG, userId: 'outsider' })).json())).toEqual([theirs.id]);
    });

    it('shows a proposal filed through the route as the member\'s own', async () => {
      const filed = await inject({
        method: 'POST',
        url: '/api/mutation-proposals',
        payload: { sourceHash: 'hash-9', mutationKind: 'guardrail', changes: { rule: 'no pii' }, rationale: 'r', expectedOutcome: 'o', risk: 'medium', confidence: 0.5 },
      });
      expect(filed.statusCode).toBe(201);

      const res = await list('?sourceHash=hash-9', { role: 'viewer', userId: 'user-viewer' });

      expect(res.json()).toEqual([expect.objectContaining({
        id: filed.json().id, organizationId: ORG, authorType: 'human', authorId: EDITOR, mutationKind: 'guardrail', changes: { rule: 'no pii' }, status: 'proposed',
      })]);
    });

    it('refuses an unknown status and a blank or over-long source hash', async () => {
      const badStatus = await list('?status=promoted');
      expect(badStatus.statusCode).toBe(422);
      expect(badStatus.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      expect((await list('?sourceHash=%20')).statusCode).toBe(422);
      expect((await list('?sourceHash=' + 'h'.repeat(256))).statusCode).toBe(422);
    });
  });

  describe('GET /api/mutation-proposals/:id', () => {
    const fetch = (id: string, who: Partial<TestCaller> = {}) =>
      inject({ method: 'GET', url: `/api/mutation-proposals/${id}` }, who);

    it('answers the organization\'s proposal with its whole record', async () => {
      const proposal = file(ORG, 'hash-1', '2026-02-01T00:00:00Z');

      const res = await fetch(proposal.id, { role: 'viewer', userId: 'user-viewer' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(proposal);
      expect(res.json()).toMatchObject({
        organizationId: ORG, sourceHash: 'hash-1', mutationKind: 'prompt', authorType: 'system', authorId: 'goal-evolver',
        risk: 'low', confidence: 0.7, status: 'proposed', evaluationStatus: 'pending', promotedReleaseId: null,
      });
    });

    it('answers another organization\'s proposal exactly as it answers an unknown one', async () => {
      const theirs = file(OTHER_ORG, 'hash-1', '2026-02-01T00:00:00Z');

      const foreign = await fetch(theirs.id);
      const unknown = await fetch('no-such-proposal');

      expect(foreign.statusCode).toBe(404);
      expect(foreign.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'mutation proposal not found' } });
      expect(unknown.json()).toEqual(foreign.json());
      expect((await fetch(theirs.id, { orgId: OTHER_ORG, userId: 'outsider' })).json().id).toBe(theirs.id);
    });

    it('refuses a blank id', async () => {
      const blank = await fetch('%20');
      expect(blank.statusCode).toBe(422);
      expect(blank.json().error.code).toBe('VALIDATION_ERROR');
    });
  });
});
