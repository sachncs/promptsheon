import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { OrgRole } from '@promptsheon/shared';
import { ToolRegistry } from '../src/application/execution-ports.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { CaseProposalService } from '../src/application/case-proposal-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { buildRepos, type Repos } from '../src/repos/factory.js';
import { registerCaseProposalRoutes } from '../src/routes/case-proposals.js';
import { createPlatformToolAdapters } from '../src/tools/platform.js';
import { seedCapability } from './application/release-fixtures.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-a';
const OTHER = 'org-b';
const allow = { authorize: () => true };
const PROPOSAL = { inputs: { question: 'Refund after 20 days?' }, expected: 'Refunds end after 17 days.', rationale: 'Run e1 answered wrongly.' };

describe('reviewing proposed cases', () => {
  let db: Database.Database;
  let repos: Repos;
  let registry: ToolRegistry;
  let app: FastifyInstance;
  let datasetId: string;

  /** Files a proposal the way an agent run does, through the platform tool. */
  const propose = async (key: string, org = ORG, dataset = datasetId) =>
    registry.invoke('platform.datasets.propose_case', { datasetId: dataset, ...PROPOSAL, rationale: `${PROPOSAL.rationale} ${key}` },
      { organizationId: org, executionId: 'execution-1', idempotencyKey: key, signal: new AbortController().signal }, allow) as Promise<{ proposalId: string }>;

  const appAs = async (role: OrgRole, org = ORG, userId = `u-${role}`) => {
    app = Fastify();
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext(org, role, userId); });
    const governor = new AutonomyGovernor({ store: repos.decisions, audit: new AuditChain(db, false) });
    registerCaseProposalRoutes(app, new CaseProposalService({ decisions: repos.decisions, datasets: repos.dataset, governor, atomically: (work) => db.transaction(work)() }));
    await app.ready();
    return app;
  };
  const decide = (proposalId: string, accept: boolean, dataset = datasetId) =>
    app.inject({ method: 'POST', url: `/api/datasets/${dataset}/proposals/${proposalId}/decision`, payload: { accept, reason: accept ? 'Real gap' : 'Duplicate' } });
  const pending = (dataset = datasetId) => app.inject({ method: 'GET', url: `/api/datasets/${dataset}/proposals` });
  const caseCount = () => repos.dataset.findCasesInOrg(datasetId, ORG)!.length;

  beforeEach(() => {
    db = buildTestDb();
    repos = buildRepos(db);
    for (const org of [ORG, OTHER]) {
      db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-12-01', '2026-12-01')").run(org, org, org);
      repos.decisions.configure(org, { level: 'propose', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 }, 'u-admin');
    }
    datasetId = seedCapability(db, ORG, 'cap-a').datasetId;
    seedCapability(db, OTHER, 'cap-b');
    registry = new ToolRegistry();
    const governor = new AutonomyGovernor({ store: repos.decisions, audit: new AuditChain(db, false) });
    for (const tool of createPlatformToolAdapters({
      capabilities: repos.capability, releases: repos.release, executions: repos.execution, evals: repos.eval, datasets: repos.dataset, proposals: repos.decisions, governor,
    })) registry.register(tool);
  });
  afterEach(async () => {
    await app?.close();
    db.close();
  });

  it('adds exactly the proposed case once an editor accepts it, recorded as their decision', async () => {
    const { proposalId } = await propose('k1');
    await appAs('editor');
    expect((await pending()).json()).toEqual({ items: [expect.objectContaining({
      id: proposalId, datasetId, proposedBy: 'agent-run:execution-1', executionId: 'execution-1',
      case: { inputs: JSON.stringify(PROPOSAL.inputs), expected: PROPOSAL.expected, description: '' },
    })] });
    const before = caseCount();

    const accepted = await decide(proposalId, true);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ decision: 'accepted', proposalId, case: { inputs: JSON.stringify(PROPOSAL.inputs), expected: PROPOSAL.expected } });
    expect(caseCount()).toBe(before + 1);
    expect((await pending()).json()).toEqual({ items: [] });
    expect(repos.decisions.list(ORG, { subjectKind: 'dataset', limit: 5 })[0]).toMatchObject({
      actorKind: 'person', actorId: 'u-editor', action: 'dataset.case.accepted', reason: 'Real gap', evidence: { proposalId, caseId: accepted.json().case.id },
    });
    expect(repos.decisions.find(ORG, proposalId)?.evidence).toMatchObject({ outcome: { decision: 'accepted', by: 'u-editor' } });

    // A proposal is decided once: accepting or rejecting it again changes nothing.
    expect((await decide(proposalId, true)).json()).toMatchObject({ error: { code: 'PROPOSAL_DECIDED' } });
    expect((await decide(proposalId, false)).statusCode).toBe(409);
    expect(caseCount()).toBe(before + 1);
  });

  it('adds nothing for a rejected proposal', async () => {
    const { proposalId } = await propose('k1');
    await appAs('admin');
    const before = caseCount();
    expect((await decide(proposalId, false)).json()).toEqual({ decision: 'rejected', proposalId });
    expect(caseCount()).toBe(before);
    expect((await pending()).json()).toEqual({ items: [] });
    expect(repos.decisions.list(ORG, { subjectKind: 'dataset', limit: 1 })[0]).toMatchObject({ action: 'dataset.case.rejected', actorId: 'u-admin' });
  });

  it('settles a proposal for only one of two reviewers deciding at once', async () => {
    const { proposalId } = await propose('k1');
    expect(repos.decisions.settleOnce(ORG, proposalId, { decision: 'accepted' })).toBe(true);
    expect(repos.decisions.settleOnce(ORG, proposalId, { decision: 'rejected' })).toBe(false);
    expect(repos.decisions.settleOnce(OTHER, proposalId, { decision: 'rejected' })).toBe(false);
    expect(repos.decisions.find(ORG, proposalId)?.evidence).toMatchObject({ outcome: { decision: 'accepted' } });
  });

  it('lets only editors and admins decide, and only within the organization and dataset of the proposal', async () => {
    const { proposalId } = await propose('k1');
    for (const role of ['viewer', 'approver'] as const) {
      await appAs(role);
      expect((await decide(proposalId, true)).statusCode).toBe(403);
      expect((await pending()).statusCode).toBe(200);
      await app.close();
    }
    await appAs('admin', OTHER);
    expect((await decide(proposalId, true)).statusCode).toBe(404);
    expect((await pending()).statusCode).toBe(404);
    await app.close();

    // The proposal's own id under another dataset of the same organization is not found either.
    const otherDataset = repos.dataset.createInOrg({ capabilityId: 'cap-a', name: 'other' }, ORG)!;
    await appAs('editor');
    expect((await decide(proposalId, true, otherDataset.id)).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/datasets/${datasetId}/proposals/${proposalId}/decision`, payload: { accept: true } })).statusCode).toBe(422);
    // Any other decision record is not a proposal.
    const unrelated = repos.decisions.record(ORG, {
      actorKind: 'platform', actorId: 'observer', action: 'observer.mined', subjectKind: 'dataset', subjectId: datasetId, reason: 'r',
      evidence: { case: { inputs: '{}', expected: 'x', description: '' }, executionId: 'e' },
    });
    expect((await decide(unrelated.id, true)).statusCode).toBe(404);
    expect(caseCount()).toBe(0);
  });

  it('keeps proposed cases out of a sealed dataset unless an admin accepts them', async () => {
    const { proposalId } = await propose('k1');
    db.prepare('UPDATE datasets SET sealed = 1 WHERE id = ?').run(datasetId);
    await appAs('editor');
    expect((await decide(proposalId, true)).json()).toMatchObject({ error: { code: 'DATASET_SEALED' } });
    expect(repos.decisions.find(ORG, proposalId)?.evidence).not.toHaveProperty('outcome');
    await app.close();
    await appAs('admin');
    expect((await decide(proposalId, true)).statusCode).toBe(200);
  });
});
