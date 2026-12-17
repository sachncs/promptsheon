import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { EvalRunSource, Manifest, Schedule } from '@promptsheon/shared';
import { buildTestDb } from './helpers/db.js';
import { PRECONDITION_FAILED_BODY, refusingPreconditions } from './helpers/preconditions.js';
import { PreconditionFailedError } from '../src/application/precondition-gate.js';
import { buildTestConfig } from './helpers/config.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import { buildExecutorHarness } from './helpers/executor-harness.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { RouterModelAdapter } from '../src/application/provider-adapters.js';
import { LlmRouter } from '../src/llm/router.js';
import { buildRepos } from '../src/repos/factory.js';
import { AuditChain } from '../src/audit/chain.js';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { computeManifestHashFromJson } from '../src/repos/manifest.js';
import { ReleaseEvaluationRunner, ReleaseEvaluationMisconfiguredError, type ReleaseCaseScorer } from '../src/application/release-evaluation-runner.js';
import type { ActualOutput } from '../src/agents/evaluation/evaluation.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import type { DecisionRecord } from '../src/repos/decisions.js';
import { CANARY_ROTATION_ACTIONS, CanaryRotationService, CANARY_STEP_PERCENT } from '../src/application/canary-rotation-service.js';
import { ReleaseService } from '../src/application/release-service.js';
import { createReleaseEvaluationGate } from '../src/application/release-evaluation.js';
import { releaseEvaluationSource } from '../src/composition.js';
import { buildEvalScheduleHandler, buildReleaseRotationScheduleHandler, SCHEDULED_SPEND_ACTIONS } from '../src/scheduler/release-schedules.js';

type Repos = ReturnType<typeof buildRepos>;

const NODE_ID = 'answer';
const YES = '{"answer":"yes"}';
const NO = '{"answer":"no"}';
/** How long the replay endpoint holds an answer to keep an evaluation running. */
const SLOW_ANSWER_MS = 300;

/** A Claude node that reliably answers {@link YES}, so the deterministic scorer passes YES cases and fails NO ones. */
function evalManifest(): Manifest {
  const node = buildSubCapability(NODE_ID);
  const answer = {
    ...node,
    manifest: {
      ...node.manifest,
      prompt: { systemPrompt: `Reply with exactly this JSON object and nothing else, without code fences: ${YES}`, userTemplate: '{{input}}' },
      model: { provider: 'anthropic', modelId: CLAUDE_MODEL_ID, temperature: 0, maxTokens: 32 },
    },
  };
  // A generous wall-clock budget so recording against the live API never times out.
  return buildManifest([answer], [], {
    runtime: { ...buildManifest([]).runtime, totalTimeoutMs: 30_000 },
    evaluation: { datasets: [], scorers: ['deterministic'], passThreshold: 0.5 },
  });
}

function seedOrg(db: Database.Database, suffix: string): { workspaceId: string; capabilityId: string } {
  const workspaceId = `ws-${suffix}`;
  const capabilityId = `cap-${suffix}`;
  db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')").run(`org-${suffix}`, suffix, suffix);
  db.prepare("INSERT INTO workspaces (id, name, organization, created_at, updated_at, org_id) VALUES (?, ?, ?, 'now', 'now', ?)").run(workspaceId, suffix, suffix, `org-${suffix}`);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(`proj-${suffix}`, workspaceId, suffix);
  db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(capabilityId, `proj-${suffix}`, suffix);
  return { workspaceId, capabilityId };
}

function seedRelease(repos: Repos, capabilityId: string, status: 'draft' | 'canary', manifest: string, canaryPercent = 0) {
  const release = repos.release.create({ capabilityId, capabilityVersion: 1, capabilityVersionId: null, manifest, environment: 'prod', createdBy: 'maker', canaryPercent });
  if (status === 'canary') repos.release.updateStatusInOrg(release.id, release.id.length ? orgOfCapability(capabilityId) : '', 'canary');
  return repos.release.findByIdInOrg(release.id, orgOfCapability(capabilityId))!;
}

function orgOfCapability(capabilityId: string): string {
  return `org-${capabilityId.slice('cap-'.length)}`;
}

function seedDataset(repos: Repos, capabilityId: string, expectedOutputs: string[]) {
  const dataset = repos.dataset.create({ capabilityId, name: `ds-${capabilityId}-${Math.random()}` });
  for (const expected of expectedOutputs) repos.dataset.addCase(dataset.id, { inputs: '{"q":1}', expected });
  return dataset;
}

function schedule(workspaceId: string, releaseId: string, kind: string): Schedule {
  return { id: 'sched-1', workspaceId, releaseId, kind, cron: '* * * * *', webhookPath: '', nextFireAt: 'now', lastFireAt: null, firedCount: 0, enabled: true, createdAt: 'now', createdBy: 'u' };
}

describe('scheduled release evaluation and rotation', () => {
  let db: Database.Database;
  let repos: Repos;
  let replay: ClaudeReplay;

  beforeAll(async () => { replay = await startClaude('release-schedules'); });
  afterAll(async () => { await replay.close(); });

  beforeEach(() => {
    db = buildTestDb();
    repos = buildRepos(db);
  });
  afterEach(() => db.close());

  /**
   * A runner whose release executions call Claude through the production
   * router adapter; `requests()` counts the Messages API calls it made.
   */
  function buildRunner() {
    const router = new LlmRouter(undefined, undefined, undefined, { retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
    const adapter = new RouterModelAdapter({ complete: (request) => router.complete({ ...request, baseUrl: replay.url, apiKey: 'replayed' }) });
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const sentBefore = replay.requests.length;
    const store = {
      findReleaseInOrg: (id: string, org: string) => repos.release.findByIdInOrg(id, org),
      findDatasetsForCapabilityInOrg: (cap: string, org: string) => repos.dataset.findByCapabilityIdInOrg(cap, org),
      findCases: (id: string) => repos.dataset.findCases(id),
      startReleaseRuns: (d: Parameters<typeof repos.eval.startReleaseRuns>[0], org: string) => repos.eval.startReleaseRuns(d, org),
      updateRun: (id: string, d: Parameters<typeof repos.eval.updateRun>[1]) => repos.eval.updateRun(id, d),
      addResult: (d: Parameters<typeof repos.eval.addResult>[0]) => repos.eval.addResult(d),
      endRuns: (ids: readonly string[], status: 'cancelled' | 'interrupted', error: string) => repos.eval.endRuns(ids, status, error),
      heartbeatRuns: (ids: readonly string[]) => repos.eval.heartbeatRuns(ids),
    };
    return { runner: new ReleaseEvaluationRunner(store, () => new EvaluationAgent(buildTestConfig()), executor), requests: () => replay.requests.length - sentBefore };
  }

  describe('ReleaseEvaluationRunner', () => {
    it('records one scored run per dataset, executing the release manifest once per case', async () => {
      const { workspaceId, capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, capabilityId, [YES, NO]);
      seedDataset(repos, capabilityId, [YES]);
      const { runner, requests } = buildRunner();

      const outcome = await runner.run(release.id, 'org-a');

      expect(workspaceId).toBe('ws-a');
      expect(outcome.kind).toBe('completed');
      expect(requests()).toBe(3);
      const runs = repos.eval.findRunsByReleaseIdInOrg(release.id, 'org-a');
      expect(runs).toHaveLength(2);
      expect(runs.map((run) => run.status).sort()).toEqual(['failed', 'passed']);
      for (const run of runs) {
        expect(run.finishedAt).not.toBeNull();
        expect(repos.eval.findResultsByRunId(run.id)).toHaveLength(run.total);
      }
      const passed = runs.find((run) => run.status === 'passed')!;
      expect(passed.score).toBe(1);
      const failed = runs.find((run) => run.status === 'failed')!;
      expect(failed.score).toBe(0.5);
    });

    it('hands the scorer the run\'s tool calls along with its output', async () => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, capabilityId, [YES]);
      const toolCalls = [{ tool: 'issue_refund', args: { orderId: 'A1' }, result: { ok: true } }];
      const executor = {
        execute: async (manifestHash: string) => ({
          executionId: 'e1', manifestHash, status: 'completed' as const, startedAt: '', endedAt: '',
          nodeResults: { [NODE_ID]: { nodeId: NODE_ID, status: 'completed' as const, output: YES, latencyMs: 0, costUsd: 0, totalTokens: 0, error: '', toolCalls } },
          totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
        }),
      };
      const seen: ActualOutput[] = [];
      const agent = new EvaluationAgent(buildTestConfig());
      const scorer: ReleaseCaseScorer = {
        listEvaluators: () => agent.listEvaluators(),
        runEval: (run, cases, getActual, onProgress, manifest, onCaseResult) =>
          agent.runEval(run, cases, async (inputs) => {
            const actual = await getActual(inputs);
            seen.push(actual);
            return actual;
          }, onProgress, manifest, onCaseResult),
      };
      const store = {
        findReleaseInOrg: (id: string, org: string) => repos.release.findByIdInOrg(id, org),
        findDatasetsForCapabilityInOrg: (cap: string, org: string) => repos.dataset.findByCapabilityIdInOrg(cap, org),
        findCases: (id: string) => repos.dataset.findCases(id),
        startReleaseRuns: (d: Parameters<typeof repos.eval.startReleaseRuns>[0], org: string) => repos.eval.startReleaseRuns(d, org),
        updateRun: (id: string, d: Parameters<typeof repos.eval.updateRun>[1]) => repos.eval.updateRun(id, d),
        addResult: (d: Parameters<typeof repos.eval.addResult>[0]) => repos.eval.addResult(d),
        endRuns: (ids: readonly string[], status: 'cancelled' | 'interrupted', error: string) => repos.eval.endRuns(ids, status, error),
        heartbeatRuns: (ids: readonly string[]) => repos.eval.heartbeatRuns(ids),
      };

      await new ReleaseEvaluationRunner(store, () => scorer, executor).run(release.id, 'org-a');

      expect(seen).toEqual([{ output: YES, toolCalls }]);
    });

    it('records case-level failures as results instead of throwing', async () => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, capabilityId, [YES]);
      const { runner } = buildRunner();
      replay.injectFault({ status: 500 });

      await runner.run(release.id, 'org-a');

      const [run] = repos.eval.findRunsByReleaseIdInOrg(release.id, 'org-a');
      expect(run?.status).toBe('failed');
      expect(repos.eval.findResultsByRunId(run!.id)[0]?.error).toContain('evaluation error');
    });

    it.each([
      ['no datasets', (repos: Repos, cap: string) => { void repos; void cap; }, 'no evaluation datasets'],
      ['an empty dataset', (repos: Repos, cap: string) => { repos.dataset.create({ capabilityId: cap, name: 'empty' }); }, 'has no cases'],
    ])('throws a misconfiguration for %s', async (_name, arrange, message) => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      arrange(repos, capabilityId);
      const { runner } = buildRunner();

      await expect(runner.run(release.id, 'org-a')).rejects.toThrow(message);
      expect(repos.eval.findRunsByReleaseIdInOrg(release.id, 'org-a')).toHaveLength(0);
    });

    it.each([
      ['not JSON', '{nope', 'not valid JSON'],
      ['an invalid manifest', '{"id":"x"}', 'invalid manifest'],
    ])('throws a misconfiguration for a manifest that is %s', async (_name, manifest, message) => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', manifest);
      seedDataset(repos, capabilityId, [YES]);
      const { runner } = buildRunner();

      await expect(runner.run(release.id, 'org-a')).rejects.toBeInstanceOf(ReleaseEvaluationMisconfiguredError);
      await expect(runner.run(release.id, 'org-a')).rejects.toThrow(message);
    });

    it('does not see another organization\'s release or datasets', async () => {
      const a = seedOrg(db, 'a');
      seedOrg(db, 'b');
      const release = seedRelease(repos, a.capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, a.capabilityId, [YES]);
      const { runner, requests } = buildRunner();

      await expect(runner.run(release.id, 'org-b')).rejects.toThrow('no longer exists');
      expect(requests()).toBe(0);
    });

    it('refuses to start a second evaluation of a release while one runs', async () => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, capabilityId, [YES]);
      const { runner, requests } = buildRunner();
      // Claude's answer is held back so the first evaluation is still running.
      replay.injectFault({ delayMs: SLOW_ANSWER_MS });

      const first = runner.run(release.id, 'org-a');
      await vi.waitFor(() => expect(requests()).toBe(1));
      await expect(runner.run(release.id, 'org-a')).resolves.toEqual({ kind: 'already_running' });
      await expect(first).resolves.toMatchObject({ kind: 'completed' });
      expect(requests()).toBe(1);

      await expect(runner.run(release.id, 'org-a')).resolves.toMatchObject({ kind: 'completed' });
      expect(requests()).toBe(2);
    });
  });

  describe('eval schedule handler', () => {
    const decisions = () => new AutonomyGovernor({ store: repos.decisions, audit: new AuditChain(db, false) });
    const recordedDecision: DecisionRecord = {
      id: 'decision-1', actorKind: 'platform', actorId: 'schedule:sched-1', action: SCHEDULED_SPEND_ACTIONS.evaluation, subjectKind: 'release', subjectId: 'rel',
      reason: '', evidence: {}, autonomyLevel: 'observe', costUsd: 0, scheduled: true, createdAt: 'now',
    };
    const fakeDecisions = () => ({ recordScheduled: vi.fn(() => recordedDecision), settle: vi.fn() });

    it('resolves the organization from the workspace, logs the finished runs and records what they spent as a settled decision', async () => {
      const { workspaceId, capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      seedDataset(repos, capabilityId, [YES]);
      const { runner } = buildRunner();
      const info = vi.fn();
      const handler = buildEvalScheduleHandler({ workspaces: repos.workspace, evaluations: runner, history: repos.eval, alerts: { broadcast: vi.fn() }, decisions: decisions(), logger: { info, warn: vi.fn() } });

      await handler(schedule(workspaceId, release.id, 'eval'));

      const [run] = repos.eval.findRunsByReleaseIdInOrg(release.id, 'org-a');
      expect(run?.status).toBe('passed');
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ scheduleId: 'sched-1' }), 'scheduled evaluation finished');
      const recorded = repos.decisions.list('org-a', { subjectKind: 'release', subjectId: release.id, limit: 10 });
      expect(recorded).toEqual([expect.objectContaining({
        actorKind: 'platform', actorId: 'schedule:sched-1', action: SCHEDULED_SPEND_ACTIONS.evaluation,
        evidence: { scheduleId: 'sched-1', outcome: { status: 'completed', runs: [{ id: run!.id, status: 'passed', score: 1 }] } },
      })]);
      // The release's one execution was priced, so the spend is what it cost.
      expect(recorded[0]!.costUsd).toBeGreaterThan(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE action = 'decision.completed' AND resource_id = ?").get(recorded[0]!.id)).toEqual({ n: 1 });
    });

    it('records a misconfigured evaluation as a failed decision without backing off the organization\'s autonomy', async () => {
      const { workspaceId, capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));
      const { runner, requests } = buildRunner();
      const handler = buildEvalScheduleHandler({ workspaces: repos.workspace, evaluations: runner, history: repos.eval, alerts: { broadcast: vi.fn() }, decisions: decisions(), logger: { info: vi.fn(), warn: vi.fn() } });

      await expect(handler(schedule(workspaceId, release.id, 'eval'))).rejects.toThrow('no evaluation datasets');

      expect(requests()).toBe(0);
      expect(repos.decisions.list('org-a', { subjectKind: 'release', subjectId: release.id, limit: 10 })).toEqual([expect.objectContaining({
        action: SCHEDULED_SPEND_ACTIONS.evaluation, costUsd: 0,
        evidence: { scheduleId: 'sched-1', outcome: { status: 'failed', error: expect.stringContaining('no evaluation datasets') } },
      })]);
      expect(repos.decisions.settings('org-a')).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    });

    it('throws for a workspace without an organization, recording nothing', async () => {
      const recorder = fakeDecisions();
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => null },
        evaluations: { start: vi.fn() },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: recorder,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      await expect(handler(schedule('ws-x', 'rel', 'eval'))).rejects.toThrow('without an organization');
      expect(recorder.recordScheduled).not.toHaveBeenCalled();
    });

    it('fails a fire refused by a precondition, recording which precondition refused it on the decision', async () => {
      const recorder = fakeDecisions();
      const preconditions = refusingPreconditions();
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => 'org-a' },
        evaluations: { start: async (releaseId, organizationId) => preconditions.assertSatisfied({ organizationId, capabilityId: releaseId, actorId: null }).then(() => ({ kind: 'already_running' as const })) },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: recorder,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      await expect(handler(schedule('ws-a', 'rel', 'eval'))).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(recorder.settle).toHaveBeenCalledWith('org-a', 'decision-1', {
        succeeded: false, costUsd: 0, outcome: { status: 'failed', error: PRECONDITION_FAILED_BODY.error.message },
      });
    });

    it('skips and logs when an evaluation is already running, settling its decision as skipped at no cost', async () => {
      const info = vi.fn();
      const recorder = fakeDecisions();
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => 'org-a' },
        evaluations: { start: async () => ({ kind: 'already_running' }) },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: recorder,
        logger: { info, warn: vi.fn() },
      });
      await handler(schedule('ws-a', 'rel', 'eval'));
      expect(info).toHaveBeenCalledWith(expect.anything(), 'scheduled evaluation skipped: one is already running');
      expect(recorder.settle).toHaveBeenCalledWith('org-a', 'decision-1', { succeeded: true, costUsd: 0, outcome: { status: 'skipped', reason: expect.any(String) } });
    });

    it('skips, at no cost, when another request continued the release\'s cut-short evaluation to its end first', async () => {
      const info = vi.fn();
      const recorder = fakeDecisions();
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => 'org-a' },
        evaluations: { start: async () => ({ kind: 'already_ended', runs: [] }) },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: recorder,
        logger: { info, warn: vi.fn() },
      });
      await handler(schedule('ws-a', 'rel', 'eval'));
      expect(info).toHaveBeenCalledWith(expect.anything(), 'scheduled evaluation skipped: another request continued the evaluation to its end');
      expect(recorder.settle).toHaveBeenCalledWith('org-a', 'decision-1', { succeeded: true, costUsd: 0, outcome: { status: 'skipped', reason: expect.stringMatching(/already ended/) } });
    });

    it('settles a stopped evaluation as unsuccessful, with what it spent before it stopped', async () => {
      const recorder = fakeDecisions();
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => 'org-a' },
        evaluations: { start: async () => ({ kind: 'started', runs: [], done: Promise.resolve({ kind: 'stopped', runs: [], costUsd: 0.125 }) }) },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: recorder,
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      await handler(schedule('ws-a', 'rel', 'eval'));
      expect(recorder.settle).toHaveBeenCalledWith('org-a', 'decision-1', { succeeded: false, costUsd: 0.125, outcome: { status: 'stopped', runs: [] } });
    });

    it('records the decision before the evaluation starts, so no spend goes unrecorded', async () => {
      const order: string[] = [];
      const handler = buildEvalScheduleHandler({
        workspaces: { findOrganizationId: () => 'org-a' },
        evaluations: { start: async () => { order.push('start'); return { kind: 'started', runs: [], done: Promise.resolve({ kind: 'completed', runs: [], costUsd: 0.25 }) }; } },
        history: { findRunsByReleaseIdInOrg: () => [] },
        alerts: { broadcast: vi.fn() },
        decisions: {
          recordScheduled: () => { order.push('record'); throw new Error('decision store unavailable'); },
          settle: vi.fn(),
        },
        logger: { info: vi.fn(), warn: vi.fn() },
      });
      await expect(handler(schedule('ws-a', 'rel', 'eval'))).rejects.toThrow('decision store unavailable');
      expect(order).toEqual(['record']);
    });
  });

  describe('CanaryRotationService', () => {
    function buildRotation() {
      const audit = new AuditChain(db, false);
      const releaseService = new ReleaseService(
        repos.release,
        { computeManifestHash: computeManifestHashFromJson, findApprovals: () => [{ userId: 'u1', vote: 'approve' }, { userId: 'u2', vote: 'approve' }] },
        audit,
        { voterRole: () => 'approver' },
        createReleaseEvaluationGate(releaseEvaluationSource(repos)),
      );
      return new CanaryRotationService(repos.release, repos.eval, releaseService, audit, governor(audit), atomically);
    }

    const atomically = <T>(work: () => T): T => db.transaction(work)();

    function governor(audit: AuditChain): AutonomyGovernor {
      return new AutonomyGovernor({ store: repos.decisions, audit });
    }

    /** The decisions recorded about a release, oldest first. */
    function decisionsAbout(releaseId: string, org: string) {
      // Decisions of one rotation can share a millisecond, so they are ordered as they were written.
      const ids = db.prepare("SELECT id FROM decision_records WHERE organization_id = ? AND subject_kind = 'release' AND subject_id = ? ORDER BY rowid").pluck().all(org, releaseId);
      return ids.map((id) => repos.decisions.find(org, String(id)));
    }

    function seedCanary(suffix: string, percent: number) {
      const { capabilityId } = seedOrg(db, suffix);
      const release = seedRelease(repos, capabilityId, 'canary', JSON.stringify(evalManifest()), percent);
      const dataset = seedDataset(repos, capabilityId, [YES]);
      return { release, dataset, org: `org-${suffix}` };
    }

    function recordRun(releaseId: string, datasetId: string, org: string, status: 'passed' | 'failed' | 'running', score: number) {
      const run = repos.eval.createRun({ releaseId, datasetId, scorer: 'deterministic', source: 'release' }, org)!;
      if (status !== 'running') repos.eval.updateRun(run.id, { status, score, passed: 0, failed: 0, total: 1 });
      return run;
    }

    it('raises a healthy canary by one step and records the transition and audit entry', () => {
      const { release, dataset, org } = seedCanary('a', 0);
      recordRun(release.id, dataset.id, org, 'passed', 1);

      const outcome = buildRotation().rotate(release.id, org, 'sched-1');

      expect(outcome).toEqual({ action: 'raised', fromPercent: 0, toPercent: CANARY_STEP_PERCENT });
      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'canary', canaryPercent: CANARY_STEP_PERCENT });
      expect(repos.release.listTransitions(release.id).at(-1)).toMatchObject({ fromStatus: 'canary', toStatus: 'canary', actorId: 'api' });
      const audited = db.prepare("SELECT action, details FROM audit_entries WHERE resource_id = ?").all(release.id) as Array<{ action: string; details: string }>;
      expect(audited).toEqual([expect.objectContaining({ action: 'release.canary' }), expect.objectContaining({ action: CANARY_ROTATION_ACTIONS.raised })]);
    });

    it('records each change it makes as a settled platform decision of the schedule', () => {
      const { release, dataset, org } = seedCanary('a', 75);
      const run = recordRun(release.id, dataset.id, org, 'passed', 1);

      buildRotation().rotate(release.id, org, 'sched-1');

      expect(decisionsAbout(release.id, org)).toEqual([
        expect.objectContaining({
          actorKind: 'platform', actorId: 'schedule:sched-1', action: CANARY_ROTATION_ACTIONS.raised,
          evidence: { scheduleId: 'sched-1', evaluationRunId: run.id, fromPercent: 75, toPercent: 100, outcome: { status: 'raised', canaryPercent: 100 } },
        }),
        expect.objectContaining({
          actorKind: 'platform', actorId: 'schedule:sched-1', action: CANARY_ROTATION_ACTIONS.promoted,
          evidence: { scheduleId: 'sched-1', evaluationRunId: run.id, fromPercent: 75, outcome: { status: 'active' } },
        }),
      ]);
    });

    it('records nothing for a canary it leaves alone', () => {
      const { release, org } = seedCanary('a', 25);

      buildRotation().rotate(release.id, org, 'sched-1');

      expect(decisionsAbout(release.id, org)).toEqual([]);
    });

    it('promotes the canary once the step reaches full traffic', () => {
      const { release, dataset, org } = seedCanary('a', 75);
      recordRun(release.id, dataset.id, org, 'passed', 1);

      const outcome = buildRotation().rotate(release.id, org, 'sched-1');

      expect(outcome).toEqual({ action: 'promoted', fromPercent: 75 });
      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'active', canaryPercent: 0 });
      expect(repos.release.listTransitions(release.id).at(-1)).toMatchObject({ fromStatus: 'canary', toStatus: 'active' });
    });

    it('promotes a canary that already sits at full traffic without raising it again', () => {
      const { release, dataset, org } = seedCanary('a', 100);
      recordRun(release.id, dataset.id, org, 'passed', 1);

      expect(buildRotation().rotate(release.id, org, 'sched-1')).toEqual({ action: 'promoted', fromPercent: 100 });
      expect(repos.release.findByIdInOrg(release.id, org)?.status).toBe('active');
    });

    it('walks 0 to active over successive healthy rotations', () => {
      const { release, dataset, org } = seedCanary('a', 0);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      const rotation = buildRotation();

      const actions = [1, 2, 3, 4].map(() => rotation.rotate(release.id, org, 'sched-1').action);

      expect(actions).toEqual(['raised', 'raised', 'raised', 'promoted']);
      expect(repos.release.findByIdInOrg(release.id, org)?.status).toBe('active');
    });

    it.each([
      ['has no evaluation', null, 'no evaluation result'],
      ['is still evaluating', 'running' as const, 'still running'],
      ['failed its evaluation', 'failed' as const, 'rollback is left to the canary monitor'],
    ])('leaves a canary alone when it %s', (_name, status, reason) => {
      const { release, dataset, org } = seedCanary('a', 25);
      if (status) recordRun(release.id, dataset.id, org, status, 0.1);

      const outcome = buildRotation().rotate(release.id, org, 'sched-1');

      expect(outcome).toMatchObject({ action: 'skipped' });
      expect((outcome as { reason: string }).reason).toContain(reason);
      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'canary', canaryPercent: 25 });
    });

    it('needs the auto-promote level for a rotation only when the organization chose so', () => {
      const { release, dataset, org } = seedCanary('a', 25);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      const rotation = buildRotation();
      const configure = (level: 'auto-canary' | 'auto-promote', canaryRotationNeedsAutoPromote?: boolean) =>
        repos.decisions.configure(org, { level, maxActionsPerDay: 20, maxSpendUsdPerDay: 5, canaryRotationNeedsAutoPromote }, 'u-admin');

      configure('auto-canary', true);
      const refused = rotation.rotate(release.id, org, 'sched-1');
      expect(refused).toEqual({ action: 'skipped', reason: "the organization's autonomy level is auto-canary; this needs auto-promote" });
      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'canary', canaryPercent: 25 });
      expect(decisionsAbout(release.id, org)).toEqual([]);

      // Leaving the choice out of a later change keeps it.
      configure('auto-canary');
      expect(rotation.rotate(release.id, org, 'sched-1')).toMatchObject({ action: 'skipped' });

      configure('auto-promote');
      expect(rotation.rotate(release.id, org, 'sched-1')).toEqual({ action: 'raised', fromPercent: 25, toPercent: 50 });

      configure('auto-canary', false);
      expect(rotation.rotate(release.id, org, 'sched-1')).toEqual({ action: 'raised', fromPercent: 50, toPercent: 75 });
    });

    it('skips a release that is not a canary', () => {
      const { capabilityId } = seedOrg(db, 'a');
      const release = seedRelease(repos, capabilityId, 'draft', JSON.stringify(evalManifest()));

      expect(buildRotation().rotate(release.id, 'org-a', 'sched-1')).toEqual({ action: 'skipped', reason: 'release is draft, not a canary' });
    });

    it('does not rotate another organization\'s canary', () => {
      const { release, dataset, org } = seedCanary('a', 0);
      seedOrg(db, 'b');
      recordRun(release.id, dataset.id, org, 'passed', 1);

      expect(() => buildRotation().rotate(release.id, 'org-b', 'sched-1')).toThrow('no longer exists');
      expect(repos.release.findByIdInOrg(release.id, org)?.canaryPercent).toBe(0);
    });

    it('surfaces a refused promotion so the operator sees it', () => {
      const { release, dataset, org } = seedCanary('a', 100);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      const audit = new AuditChain(db, false);
      const releaseService = new ReleaseService(repos.release, { computeManifestHash: computeManifestHashFromJson, findApprovals: () => [] }, audit, { voterRole: () => 'approver' });
      const rotation = new CanaryRotationService(repos.release, repos.eval, releaseService, audit, governor(audit), atomically);

      expect(() => rotation.rotate(release.id, org, 'sched-1')).toThrow('insufficient approvers');
      expect(repos.release.findByIdInOrg(release.id, org)?.status).toBe('canary');
      expect(decisionsAbout(release.id, org)).toEqual([expect.objectContaining({
        action: CANARY_ROTATION_ACTIONS.promoted,
        evidence: expect.objectContaining({ outcome: { status: 'failed', error: expect.stringContaining('insufficient approvers') } }),
      })]);
    });

    /** A rotation whose `attempt`-th decision record (counting from 1) fails when `fails` says so, as a full disk would. */
    function rotationFailingToRecord(fails: (action: string, attempt: number) => boolean) {
      const audit = new AuditChain(db, false);
      const releaseService = new ReleaseService(
        repos.release,
        { computeManifestHash: computeManifestHashFromJson, findApprovals: () => [{ userId: 'u1', vote: 'approve' }, { userId: 'u2', vote: 'approve' }] },
        audit,
        { voterRole: () => 'approver' },
        createReleaseEvaluationGate(releaseEvaluationSource(repos)),
      );
      const real = governor(audit);
      let attempt = 0;
      const decisions = {
        recordPlatform: (...args: Parameters<AutonomyGovernor['recordPlatform']>) => {
          attempt += 1;
          if (fails(args[1].action, attempt)) throw new Error('decision store unavailable');
          return real.recordPlatform(...args);
        },
        permitCanaryRotation: (organizationId: string) => real.permitCanaryRotation(organizationId),
      };
      return new CanaryRotationService(repos.release, repos.eval, releaseService, audit, decisions, atomically);
    }

    it('undoes a raise whose decision cannot be recorded, so no traffic change goes unrecorded', () => {
      const { release, dataset, org } = seedCanary('a', 25);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      const transitionsBefore = repos.release.listTransitions(release.id).length;
      const rotation = rotationFailingToRecord((action) => action === CANARY_ROTATION_ACTIONS.raised);

      expect(() => rotation.rotate(release.id, org, 'sched-1')).toThrow('decision store unavailable');

      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'canary', canaryPercent: 25 });
      expect(repos.release.listTransitions(release.id)).toHaveLength(transitionsBefore);
      expect(db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE resource_id = ? AND action = 'release.canary'").get(release.id)).toEqual({ n: 0 });
      expect(decisionsAbout(release.id, org)).toEqual([]);
    });

    it('undoes a promotion whose decision cannot be recorded, and records that it failed', () => {
      const { release, dataset, org } = seedCanary('a', 100);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      // The promotion's own record fails; the record of its failure is written.
      const rotation = rotationFailingToRecord((_action, attempt) => attempt === 1);

      expect(() => rotation.rotate(release.id, org, 'sched-1')).toThrow('decision store unavailable');

      expect(repos.release.findByIdInOrg(release.id, org)).toMatchObject({ status: 'canary', canaryPercent: 100 });
      expect(decisionsAbout(release.id, org)).toEqual([expect.objectContaining({
        action: CANARY_ROTATION_ACTIONS.promoted,
        evidence: expect.objectContaining({ outcome: { status: 'failed', error: 'internal error; see the server log' } }),
      })]);
    });

    it('is driven by the release-rotation schedule handler', async () => {
      const { release, dataset, org } = seedCanary('a', 0);
      recordRun(release.id, dataset.id, org, 'passed', 1);
      const info = vi.fn();
      const handler = buildReleaseRotationScheduleHandler({ workspaces: repos.workspace, rotations: buildRotation(), logger: { info } });

      await handler(schedule('ws-a', release.id, 'release-rotation'));

      expect(repos.release.findByIdInOrg(release.id, org)?.canaryPercent).toBe(CANARY_STEP_PERCENT);
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ action: 'raised', toPercent: CANARY_STEP_PERCENT }), 'scheduled release rotation finished');
    });
  });
});
