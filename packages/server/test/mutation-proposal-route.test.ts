import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MutationProposal } from '@promptsheon/shared';
import { registerMutationProposalRoutes } from '../src/routes/mutation-proposals.js';
import { MutationProposalRepo } from '../src/repos/mutation-proposal.js';
import { MutationPromotionError, type MutationPromotionService } from '../src/application/mutation-promotion-service.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { MutationEvaluationService } from '../src/application/mutation-evaluation-service.js';
import type { OrgRole } from '@promptsheon/shared';
import { testOrgContext } from './helpers/org-context.js';
import { buildTestDb } from './helpers/db.js';

const proposal = {
  id: 'proposal-1',
  organizationId: 'org-1',
  sourceHash: 'source-hash',
  candidateHash: 'candidate-hash',
  mutationKind: 'prompt',
  changes: {},
  rationale: 'Improve clarity',
  expectedOutcome: 'Higher task success',
  authorType: 'system',
  authorId: 'goal-evolver',
  risk: 'low',
  confidence: 0.8,
  baselineScore: 0.2,
  candidateScore: 0.8,
  evaluationStatus: 'pending',
  status: 'proposed',
  evaluationRunId: null,
  baselineRunId: null,
  decisionReason: null,
  reviewedBy: null,
  reviewedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  promotedReleaseId: null,
  promotedAt: null,
} satisfies MutationProposal;

function buildApp(role: OrgRole = 'admin', userId = 'reviewer'): { app: FastifyInstance; repo: MutationProposalRepo; promotion: MutationPromotionService; evaluation: MutationEvaluationService; recordPerson: ReturnType<typeof vi.fn> } {
  const app = Fastify();
  registerErrorHandler(app);
  app.addHook('onRequest', async (request) => {
    request.orgContext = testOrgContext('org-1', role, userId);
  });
  const repo = {
    findInOrg: vi.fn(() => proposal),
    listInOrg: vi.fn(() => [proposal]),
    create: vi.fn(),
    decide: vi.fn(),
  } as unknown as MutationProposalRepo;
  const promotion = {
    validate: vi.fn(async () => ({ ...proposal, status: 'validated' as const })),
    promote: vi.fn(),
  } as unknown as MutationPromotionService;
  const evaluation = {
    attach: vi.fn(() => ({ kind: 'success' as const, proposal: { ...proposal, evaluationStatus: 'passed' as const, evaluationRunId: 'run-1' } })),
  } as unknown as MutationEvaluationService;
  const recordPerson = vi.fn();
  registerMutationProposalRoutes(app, { mutationProposalRepo: repo, promotionService: promotion, evaluationService: evaluation, decisions: { recordPerson } });
  return { app, repo, promotion, evaluation, recordPerson };
}

describe('mutation proposal routes', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('describes a deliberate promotion refusal but withholds the detail of an internal fault', async () => {
    const context = buildApp();
    app = context.app;
    const promote = vi.mocked(context.promotion.promote);
    promote.mockRejectedValueOnce(new MutationPromotionError('mutation proposal must be approved before promotion'));
    const refused = await app.inject({ method: 'POST', url: '/api/mutation-proposals/proposal-1/promote', payload: { environment: 'dev' } });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: { code: 'PROMOTION_REJECTED', message: 'mutation proposal must be approved before promotion' } });

    promote.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked at /var/lib/promptsheon/db.sqlite'));
    const faulted = await app.inject({ method: 'POST', url: '/api/mutation-proposals/proposal-1/promote', payload: { environment: 'dev' } });
    expect(faulted.statusCode).toBe(500);
    expect(faulted.body).not.toContain('SQLITE');
    expect(faulted.body).not.toContain('/var/lib');
  });

  it("refuses the retired 'simulator' author type", async () => {
    const context = buildApp();
    app = context.app;
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals',
      payload: {
        sourceHash: 'source-hash',
        mutationKind: 'prompt',
        changes: { nodeId: 'root' },
        rationale: 'Improve clarity',
        expectedOutcome: 'Higher task success',
        authorType: 'simulator',
        risk: 'low',
        confidence: 0.5,
      },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(context.repo.create).not.toHaveBeenCalled();
  });

  it('validates a candidate through the application service', async () => {
    const context = buildApp();
    app = context.app;
    const response = await app.inject({ method: 'POST', url: '/api/mutation-proposals/proposal-1/validate' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: 'proposal-1', status: 'validated' });
    expect(context.promotion.validate).toHaveBeenCalledWith({ proposalId: 'proposal-1', organizationId: 'org-1' });
  });

  it('blocks approval until the candidate is validated', async () => {
    const context = buildApp();
    app = context.app;
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals/proposal-1/decision',
      payload: { decision: 'approve', reason: 'ship it' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_REQUIRED' } });
    expect(context.repo.decide).not.toHaveBeenCalled();
  });

  it('attaches completed evaluation evidence through the application service', async () => {
    const context = buildApp();
    app = context.app;
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals/proposal-1/evaluation',
      payload: { evaluationRunId: 'run-1', baselineRunId: 'run-0' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ evaluationStatus: 'passed', evaluationRunId: 'run-1' });
    expect(context.evaluation.attach).toHaveBeenCalledWith({
      proposalId: 'proposal-1',
      organizationId: 'org-1',
      evaluationRunId: 'run-1',
      baselineRunId: 'run-0',
    });
  });

  it('refuses a caller-stated baseline score: the baseline is always a measured run', async () => {
    const context = buildApp();
    app = context.app;
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals/proposal-1/evaluation',
      payload: { evaluationRunId: 'run-1', baselineRunId: 'run-0', baselineScore: 0 },
    });

    expect(response.statusCode).toBe(422);
    expect(context.evaluation.attach).not.toHaveBeenCalled();
  });

  it('blocks approval when validation exists but evaluation has not passed', async () => {
    const context = buildApp();
    app = context.app;
    vi.mocked(context.repo.findInOrg).mockReturnValue({ ...proposal, status: 'validated' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals/proposal-1/decision',
      payload: { decision: 'approve', reason: 'ship it' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'EVALUATION_REQUIRED' } });
    expect(context.repo.decide).not.toHaveBeenCalled();
  });

  it('blocks approval when a passed evaluation has no durable evidence reference', async () => {
    const context = buildApp();
    app = context.app;
    vi.mocked(context.repo.findInOrg).mockReturnValue({ ...proposal, status: 'validated', evaluationStatus: 'passed' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/mutation-proposals/proposal-1/decision',
      payload: { decision: 'approve', reason: 'ship it' },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'EVIDENCE_REQUIRED' } });
    expect(context.repo.decide).not.toHaveBeenCalled();
  });

  describe('who may act', () => {
    const ready = { ...proposal, status: 'validated' as const, evaluationStatus: 'passed' as const, evaluationRunId: 'run-1' };
    const decide = (target: FastifyInstance) =>
      target.inject({ method: 'POST', url: '/api/mutation-proposals/proposal-1/decision', payload: { decision: 'approve', reason: 'held-out cases improved' } });

    it('lets only admins and approvers decide or promote', async () => {
      for (const role of ['editor', 'viewer'] as const) {
        const context = buildApp(role);
        app = context.app;
        vi.mocked(context.repo.findInOrg).mockReturnValue(ready);
        expect((await decide(app)).statusCode).toBe(403);
        const promoted = await app.inject({ method: 'POST', url: '/api/mutation-proposals/proposal-1/promote', payload: { environment: 'prod' } });
        expect(promoted.statusCode).toBe(403);
        expect(context.repo.decide).not.toHaveBeenCalled();
        expect(context.promotion.promote).not.toHaveBeenCalled();
        await app.close();
      }
      app = undefined;
    });

    it('lets only admins and editors propose, and never as the platform', async () => {
      const body = { sourceHash: 'source-hash', mutationKind: 'prompt', changes: {}, rationale: 'r', expectedOutcome: 'e', risk: 'low', confidence: 0.5 };
      const approver = buildApp('approver');
      app = approver.app;
      expect((await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: body })).statusCode).toBe(403);
      await app.close();

      const editor = buildApp('editor', 'u-editor');
      app = editor.app;
      const claimed = await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: { ...body, authorType: 'system' } });
      expect(claimed.statusCode).toBe(422);
      vi.mocked(editor.repo.create).mockReturnValue(proposal);
      expect((await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: body })).statusCode).toBe(201);
      expect(editor.repo.create).toHaveBeenCalledWith(expect.objectContaining({ authorType: 'human', authorId: 'u-editor', organizationId: 'org-1' }));
    });

    it('refuses to let the author approve their own proposal', async () => {
      const context = buildApp('admin', 'u-author');
      app = context.app;
      vi.mocked(context.repo.findInOrg).mockReturnValue({ ...ready, authorType: 'human', authorId: 'u-author' });
      const response = await decide(app);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'SELF_APPROVAL' } });
      expect(context.repo.decide).not.toHaveBeenCalled();
    });

    it('records the decision under the person who made it', async () => {
      const context = buildApp('approver', 'u-approver');
      app = context.app;
      vi.mocked(context.repo.findInOrg).mockReturnValue(ready);
      vi.mocked(context.repo.decide).mockReturnValue({ ...ready, status: 'approved', reviewedBy: 'u-approver' });
      expect((await decide(app)).statusCode).toBe(200);
      expect(context.repo.decide).toHaveBeenCalledWith(expect.objectContaining({ reviewerId: 'u-approver', status: 'approved' }));
      expect(context.recordPerson).toHaveBeenCalledWith('org-1', 'u-approver', expect.objectContaining({
        action: 'mutation.approved', subjectKind: 'mutation-proposal', subjectId: 'proposal-1', reason: 'held-out cases improved',
      }));
    });
  });
});

describe('filing a mutation proposal twice', () => {
  it('answers 409 PROPOSAL_EXISTS naming the proposal already filed, not a 500, and files nothing new', async () => {
    const db = buildTestDb();
    const repo = new MutationProposalRepo(db);
    const app = Fastify();
    registerErrorHandler(app);
    app.addHook('onRequest', async (request) => {
      request.orgContext = testOrgContext('org-1', 'editor', 'u-editor');
    });
    registerMutationProposalRoutes(app, {
      mutationProposalRepo: repo,
      promotionService: {} as MutationPromotionService,
      evaluationService: {} as MutationEvaluationService,
      decisions: { recordPerson: vi.fn() },
    });
    try {
      const body = { sourceHash: 'source-hash', mutationKind: 'prompt', changes: { path: 'prompt.systemPrompt', value: 'Be brief.' }, rationale: 'r', expectedOutcome: 'e', risk: 'low', confidence: 0.5 };
      const first = await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: body });
      expect(first.statusCode).toBe(201);
      const filed = first.json<MutationProposal>();

      const again = await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: { ...body, rationale: 'filed again' } });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toEqual({ error: { code: 'PROPOSAL_EXISTS', message: expect.stringContaining(filed.id), proposalId: filed.id } });
      expect(repo.listInOrg('org-1')).toHaveLength(1);

      // Other changes to the same source are a proposal of their own.
      const other = await app.inject({ method: 'POST', url: '/api/mutation-proposals', payload: { ...body, changes: { path: 'prompt.systemPrompt', value: 'Be thorough.' } } });
      expect(other.statusCode).toBe(201);
    } finally {
      await app.close();
      db.close();
    }
  });
});
