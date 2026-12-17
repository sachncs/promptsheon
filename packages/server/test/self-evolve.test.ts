import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AppConfig, Manifest, MutationProposal, OrgRole } from '@promptsheon/shared';
import { EVOLUTION_CANCELLED_ERROR, type EvolutionOptions, type EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { SELF_EVOLVE_STALE_AFTER_MS, SELF_EVOLVE_STOPPED_ERROR, SelfEvolveCancelForbiddenError, SelfEvolveService, type CycleEvolver } from '../src/application/self-evolve-service.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { SelfEvolveCycleRepo } from '../src/repos/self-evolve-cycle.js';
import { TraceRepo } from '../src/repos/trace.js';
import { TraceScoreRepo } from '../src/repos/trace-score.js';
import { computeManifestHashFromJson } from '../src/repos/manifest.js';
import { registerSelfEvolveRoutes } from '../src/routes/self-evolve.js';
import { SelfEvolveMonitor } from '../src/scheduler/self-evolve-monitor.js';
import { buildSelfEvolveScheduleHandler } from '../src/scheduler/self-evolve-schedule.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import type { Schedule } from '@promptsheon/shared';
import { buildTestDb } from './helpers/db.js';
import { PRECONDITION_FAILED_BODY, refusingPreconditions } from './helpers/preconditions.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-a';
const CAP = 'cap-a';
const T0 = Date.parse('2026-06-01T00:00:00Z');

const silentLogger = { info: () => undefined, error: () => undefined };

/** Evolver stand-in: records its calls and returns a preset result, optionally held until released. */
class StubEvolver implements CycleEvolver {
  calls: Array<{ hash: string; manifest: Manifest; options: EvolutionOptions }> = [];
  result: EvolutionResult = evolution({ passed: true, scores: [0.9] });
  error: Error | null = null;
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise((resolve) => { this.open = resolve; });
  }

  release(): void {
    this.open?.();
    this.gate = null;
  }

  async evolve(hash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult> {
    this.calls.push({ hash, manifest, options });
    if (this.gate) {
      const stopped = new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([this.gate, stopped]);
      if (options.signal?.aborted) return evolution({ passed: false, scores: [0.4], error: EVOLUTION_CANCELLED_ERROR, cost: 0.03 });
    }
    if (this.error) throw this.error;
    return this.result;
  }
}

/** An evolution result whose history has one baseline score followed by candidate scores. */
function evolution(input: { passed: boolean; scores: number[]; proposal?: Partial<MutationProposal>; error?: string; cost?: number }): EvolutionResult {
  const history = input.scores.map((score, index) => ({
    iteration: index + 1,
    manifestHash: `h${index}`,
    score,
    cost: 0,
    revised: index > 0,
    timestamp: '2026-06-01T00:00:00Z',
  }));
  return {
    passed: input.passed,
    manifestHash: 'h0',
    bestScore: Math.max(...input.scores),
    bestManifestHash: 'h0',
    iterations: history.length,
    totalCost: input.cost ?? 0.02,
    history,
    ...(input.error ? { error: input.error } : {}),
    ...(input.proposal ? { pendingApproval: true, proposals: [input.proposal as MutationProposal] } : { pendingApproval: false, proposals: [] }),
  };
}

function seedCapability(db: Database.Database, orgId: string, capabilityId: string): void {
  db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, '2026-01-01', '2026-01-01')`).run(`ws-${orgId}`, orgId);
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', '2026-01-01', '2026-01-01')`).run(`proj-${orgId}`, `ws-${orgId}`);
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', '2026-01-01', '2026-01-01')`).run(capabilityId, `proj-${orgId}`);
}

describe('self-evolve', () => {
  let db: Database.Database;
  let now: number;
  let config: Pick<AppConfig, 'selfEvolve'>;
  let capabilities: CapabilityRepo;
  let releases: ReleaseRepo;
  let datasets: DatasetRepo;
  let cycles: SelfEvolveCycleRepo;
  let evolver: StubEvolver;
  let service: SelfEvolveService;
  let releaseManifest: string;

  beforeEach(() => {
    db = buildTestDb();
    now = T0;
    config = { selfEvolve: { enabled: true, defaultCooldownSec: 0, maxConcurrent: 2, cycleBudgetUsd: 0.5 } };
    capabilities = new CapabilityRepo(db);
    releases = new ReleaseRepo(db);
    datasets = new DatasetRepo(db);
    cycles = new SelfEvolveCycleRepo(db, () => now);
    evolver = new StubEvolver();
    seedCapability(db, ORG, CAP);
    capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: true, selfEvolveMinScore: 0.8, selfEvolveMaxRevisions: 2, selfEvolveCooldownSec: 600, selfEvolveTargetEnv: 'prod' });
    releaseManifest = JSON.stringify(buildLeafManifest());
    const release = releases.create({ capabilityId: CAP, capabilityVersion: 1, capabilityVersionId: null, manifest: releaseManifest, environment: 'prod' });
    releases.updateStatusInOrg(release.id, ORG, 'active');
    service = new SelfEvolveService({ config, capabilities, releases, datasets, cycles, evolver, logger: silentLogger, now: () => now });
  });

  afterEach(() => db.close());

  async function runToEnd(): Promise<void> {
    const started = await service.start(CAP, ORG, 'manual');
    expect(started.ok).toBe(true);
    await service.idle();
  }

  describe('cycle', () => {
    it('files a proposal when a revision beats the active release, and records the scores and spend', async () => {
      evolver.result = evolution({ passed: false, scores: [0.5, 0.7, 0.75], proposal: { id: 'prop-1', candidateHash: 'cand-1' }, cost: 0.12 });
      await runToEnd();

      expect(service.state(CAP, ORG)).toMatchObject({
        enabled: true,
        status: 'proposed',
        cycleCount: 1,
        lastEvalScore: 0.5,
        lastRevisionHash: 'cand-1',
        lastProposalId: 'prop-1',
        lastCycle: { trigger: 'manual', candidateScore: 0.75, costUsd: 0.12, sourceHash: computeManifestHashFromJson(releaseManifest) },
      });
    });

    it("evolves the release manifest under the capability's threshold, budget and organization, never activating anything", async () => {
      await runToEnd();
      const call = evolver.calls[0]!;
      expect(call.options).toMatchObject({ organizationId: ORG, passThreshold: 0.8, costBudget: 0.5, maxIterations: 3 });
      expect(call.options.datasetIds).toBeUndefined();
      expect(call.manifest.metadata['capabilityId']).toBe(CAP);
    });

    it('scores against the capability dataset when one is set', async () => {
      const dataset = datasets.createInOrg({ capabilityId: CAP, name: 'golden' }, ORG)!;
      capabilities.updateInOrg(CAP, ORG, { selfEvolveDatasetId: dataset.id });
      await runToEnd();
      expect(evolver.calls[0]!.options.datasetIds).toEqual([dataset.id]);
    });

    it('adds mined datasets only while the cycle stays within the cases one evolution reads', async () => {
      const withCases = (name: string, count: number) => {
        const dataset = datasets.createInOrg({ capabilityId: CAP, name }, ORG)!;
        for (let index = 0; index < count; index += 1) datasets.addCaseInOrg(dataset.id, ORG, { inputs: `{"q":"${name} ${index}"}`, expected: 'a' });
        return dataset.id;
      };
      const golden = withCases('golden', 80);
      const small = withCases('mined small', 20);
      const large = withCases('mined large', 21);
      capabilities.updateInOrg(CAP, ORG, { selfEvolveDatasetId: golden });
      expect((await service.start(CAP, ORG, 'manual', { extraDatasetIds: [large, small] })).ok).toBe(true);
      await service.idle();
      expect(evolver.calls[0]!.options.datasetIds).toEqual([golden, small]);
    });

    it('ends healthy without revising when the release already meets the minimum score', async () => {
      evolver.result = evolution({ passed: true, scores: [0.92] });
      await runToEnd();
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'healthy', lastEvalScore: 0.92 });
      expect(service.state(CAP, ORG)?.lastRevisionHash).toBeUndefined();
    });

    it('ends without a proposal when no revision beats the release', async () => {
      evolver.result = evolution({ passed: false, scores: [0.5, 0.52, 0.51] });
      await runToEnd();
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'no_improvement', lastCycle: { candidateScore: 0.52 } });
    });

    it('fails the cycle with the reason when scoring is unavailable or the evolver throws', async () => {
      evolver.result = evolution({ passed: false, scores: [0.5], error: 'scoring unavailable: judge down' });
      await runToEnd();
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'failed', lastError: 'scoring unavailable: judge down' });

      now += 601_000;
      evolver.error = new Error('evolution capacity reached');
      await runToEnd();
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'failed', lastError: 'evolution capacity reached', cycleCount: 2 });
    });
  });

  describe('guards', () => {
    it('refuses while the server switch is off, naming the setting', async () => {
      config.selfEvolve.enabled = false;
      expect(await service.start(CAP, ORG, 'manual')).toEqual({ ok: false, refusal: { kind: 'disabled', reason: expect.stringContaining('PROMPTSHEON_SELF_EVOLVE_ENABLED') } });
      expect(evolver.calls).toHaveLength(0);
    });

    it('refuses for a capability that has not opted in', async () => {
      capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: false });
      expect(await service.start(CAP, ORG, 'manual')).toMatchObject({ ok: false, refusal: { kind: 'disabled' } });
    });

    it('hides capabilities of other organizations', async () => {
      expect(await service.start(CAP, 'org-b', 'manual')).toEqual({ ok: false, refusal: { kind: 'not_found' } });
      expect(service.state(CAP, 'org-b')).toBeNull();
    });

    it('stops: aborts a running cycle, records it as interrupted with its spend, and refuses new cycles', async () => {
      evolver.hold();
      expect((await service.start(CAP, ORG, 'manual')).ok).toBe(true);

      await service.stop();

      expect(evolver.calls[0]?.options.signal?.aborted).toBe(true);
      expect(service.state(CAP, ORG)?.lastCycle).toMatchObject({ status: 'failed', error: SELF_EVOLVE_STOPPED_ERROR, costUsd: 0.03 });
      expect(await service.start(CAP, ORG, 'manual')).toMatchObject({ ok: false, refusal: { kind: 'disabled' } });
    });

    it('runs one cycle per capability at a time', async () => {
      evolver.hold();
      expect((await service.start(CAP, ORG, 'manual')).ok).toBe(true);
      expect(await service.start(CAP, ORG, 'regression')).toEqual({ ok: false, refusal: { kind: 'in_progress' } });
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'running', cycleCount: 0 });
      evolver.release();
      await service.idle();
      expect(evolver.calls).toHaveLength(1);
    });

    it('enforces the capability cooldown after a cycle finishes', async () => {
      await runToEnd();
      now += 60_000;
      expect(await service.start(CAP, ORG, 'manual')).toEqual({ ok: false, refusal: { kind: 'cooldown', retryAfterSec: 540 } });
      expect(service.state(CAP, ORG)?.nextEligibleAt).toBe(T0 + 600_000);
      now = T0 + 600_000;
      expect((await service.start(CAP, ORG, 'manual')).ok).toBe(true);
      await service.idle();
    });

    it('stops filing proposals against one release at the revision limit', async () => {
      capabilities.updateInOrg(CAP, ORG, { selfEvolveMaxRevisions: 1, selfEvolveCooldownSec: 0 });
      evolver.result = evolution({ passed: false, scores: [0.5, 0.7], proposal: { id: 'prop-1', candidateHash: 'cand-1' } });
      await runToEnd();
      expect(await service.start(CAP, ORG, 'manual')).toEqual({ ok: false, refusal: { kind: 'revision_limit', limit: 1 } });
    });

    it('refuses without an active release in the target environment', async () => {
      capabilities.updateInOrg(CAP, ORG, { selfEvolveTargetEnv: 'staging' });
      expect(await service.start(CAP, ORG, 'manual')).toEqual({ ok: false, refusal: { kind: 'no_active_release', environment: 'staging' } });
    });

    it('refuses when the configured dataset does not exist', async () => {
      capabilities.updateInOrg(CAP, ORG, { selfEvolveDatasetId: 'missing-ds' });
      expect(await service.start(CAP, ORG, 'manual')).toEqual({ ok: false, refusal: { kind: 'dataset_missing', datasetId: 'missing-ds' } });
    });

    it('fails a running cycle only once its heartbeat is stale, so a live replica keeps its cycle', async () => {
      evolver.hold();
      await service.start(CAP, ORG, 'manual');
      const repo = cycles;

      // Another replica starting now must not fail a cycle whose heartbeat is fresh.
      expect(repo.failInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toHaveLength(0);
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'running' });

      // A beat keeps it alive past the threshold measured from its start.
      now += SELF_EVOLVE_STALE_AFTER_MS - 1;
      const cycleId = service.state(CAP, ORG)?.lastCycle?.id ?? '';
      expect(repo.heartbeat(cycleId)).toBe(true);
      now += SELF_EVOLVE_STALE_AFTER_MS - 1;
      expect(repo.failInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toHaveLength(0);

      // Once its server stops beating, the cycle is reconciled as interrupted.
      now += 2;
      expect(repo.failInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toHaveLength(1);
      expect(service.state(CAP, ORG)).toMatchObject({ status: 'failed', lastError: 'interrupted: the server running it stopped' });
      expect(repo.heartbeat(cycleId)).toBe(false);
      evolver.release();
    });

    it('ends a stale cycle whose cancel was asked for as cancelled, not failed', async () => {
      evolver.hold();
      await service.start(CAP, ORG, 'manual');
      const cycleId = service.state(CAP, ORG)?.lastCycle?.id ?? '';
      expect(cycles.requestCancel(cycleId, ORG, 'u-admin')).not.toBeNull();

      // The server running it died before it saw the cancel.
      now += SELF_EVOLVE_STALE_AFTER_MS + 1;
      expect(cycles.failInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toEqual([expect.objectContaining({ id: cycleId, status: 'cancelled' })]);
      expect(cycles.findInOrg(cycleId, ORG)?.error).toBe('cancelled by u-admin; the server running it stopped before ending it');
      evolver.release();
    });
  });

  describe('cancel', () => {
    /** How often a cycle reads whether it was cancelled, in these tests. */
    const CHECK_MS = 10;
    let store: DecisionStore;
    let governor: AutonomyGovernor;
    let governed: SelfEvolveService;

    beforeEach(() => {
      store = new DecisionStore(db, () => new Date(now));
      governor = new AutonomyGovernor({ store, audit: new AuditChain(db, false), now: () => new Date(now) });
      governed = new SelfEvolveService({ config, capabilities, releases, datasets, cycles, evolver, logger: silentLogger, governor, decisions: store, now: () => now, cancelCheckMs: CHECK_MS });
    });

    afterEach(async () => {
      evolver.release();
      await governed.stop();
    });

    const startHeld = async (startedBy = 'u-starter') => {
      evolver.hold();
      const started = await governed.start(CAP, ORG, 'manual', { startedBy });
      if (!started.ok) throw new Error('the cycle did not start');
      return started.cycle;
    };

    it('lets the member who started a cycle cancel it: it stops spending, ends cancelled with its spend, and is recorded as their decision', async () => {
      const cycle = await startHeld();
      expect(cycle).toMatchObject({ startedBy: 'u-starter', cancelRequestedBy: null });

      const cancelling = governed.cancel(ORG, CAP, cycle.id, { userId: 'u-starter', admin: false });
      expect(cancelling).toMatchObject({ id: cycle.id, status: 'running', cancelRequestedBy: 'u-starter' });
      // The cycle runs here, so the evolution's signal (and with it every model call it makes) is aborted at once.
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(true);
      await governed.idle();

      expect(cycles.findInOrg(cycle.id, ORG)).toMatchObject({ status: 'cancelled', costUsd: 0.03, error: 'cancelled by u-starter', baselineScore: 0.4 });
      expect(store.list(ORG, { limit: 10 })).toEqual([expect.objectContaining({
        actorKind: 'person', actorId: 'u-starter', action: 'self-evolve.cancelled', subjectKind: 'capability', subjectId: CAP, costUsd: 0.03,
        evidence: expect.objectContaining({ cycleId: cycle.id, status: 'cancelled', costUsd: 0.03, startedBy: 'u-starter' }),
      })]);
      // A cancelled cycle has ended: the cooldown applies from its end.
      expect(governed.state(CAP, ORG)).toMatchObject({ status: 'cancelled', cycleCount: 1 });
    });

    it('refuses a cancel from another member, but not from an admin', async () => {
      const cycle = await startHeld();
      expect(() => governed.cancel(ORG, CAP, cycle.id, { userId: 'u-other', admin: false })).toThrow(SelfEvolveCancelForbiddenError);
      expect(cycles.findInOrg(cycle.id, ORG)).toMatchObject({ status: 'running', cancelRequestedBy: null });
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(false);

      expect(governed.cancel(ORG, CAP, cycle.id, { userId: 'u-admin', admin: true })).toMatchObject({ cancelRequestedBy: 'u-admin' });
      await governed.idle();
      expect(cycles.findInOrg(cycle.id, ORG)).toMatchObject({ status: 'cancelled', error: 'cancelled by u-admin' });
      expect(store.list(ORG, { limit: 10 })).toEqual([expect.objectContaining({ actorId: 'u-admin', action: 'self-evolve.cancelled' })]);
    });

    it('returns a cycle that already ended as it is, and nothing for another capability or organization', async () => {
      expect((await governed.start(CAP, ORG, 'manual', { startedBy: 'u-starter' })).ok).toBe(true);
      await governed.idle();
      const [ended] = cycles.list(CAP, ORG, 1);
      if (!ended) throw new Error('no cycle');
      expect(governed.cancel(ORG, CAP, ended.id, { userId: 'u-other', admin: false })).toMatchObject({ id: ended.id, status: 'healthy', cancelRequestedBy: null });
      expect(governed.cancel(ORG, 'cap-other', ended.id, { userId: 'u-starter', admin: true })).toBeNull();
      expect(governed.cancel('org-b', CAP, ended.id, { userId: 'u-starter', admin: true })).toBeNull();
      expect(store.list(ORG, { limit: 10 })).toEqual([]);
    });

    it('lets only an admin cancel a cycle the platform started, closing its decision with what it spent and no backoff', async () => {
      governor.configure(ORG, 'u-admin', { level: 'propose', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 });
      evolver.hold();
      const started = await governed.start(CAP, ORG, 'regression');
      if (!started.ok) throw new Error('the cycle did not start');
      expect(started.cycle.startedBy).toBeNull();
      expect(() => governed.cancel(ORG, CAP, started.cycle.id, { userId: 'u-starter', admin: false })).toThrow(SelfEvolveCancelForbiddenError);

      governed.cancel(ORG, CAP, started.cycle.id, { userId: 'u-admin', admin: true });
      await governed.idle();

      expect(cycles.findInOrg(started.cycle.id, ORG)).toMatchObject({ status: 'cancelled', costUsd: 0.03 });
      const platform = store.list(ORG, { limit: 10 }).filter((decision) => decision.actorKind === 'platform');
      expect(platform).toEqual([expect.objectContaining({
        action: 'self-evolve.started', costUsd: 0.03, evidence: expect.objectContaining({ outcome: { status: 'cancelled', cycleId: started.cycle.id, cancelledBy: 'u-admin', costUsd: 0.03 } }),
      })]);
      expect(governor.settings(ORG)).toMatchObject({ consecutiveFailures: 0 });
    });

    it('stops a cycle cancelled on another server sharing the database within about one cancel check', async () => {
      const cycle = await startHeld();
      // A second server: it does not run the cycle, so it can only write the cancel to the cycle's row.
      const other = new SelfEvolveService({ config, capabilities, releases, datasets, cycles: new SelfEvolveCycleRepo(db, () => now), evolver: new StubEvolver(), logger: silentLogger, governor, decisions: store, now: () => now });

      const cancelledAt = performance.now();
      expect(other.cancel(ORG, CAP, cycle.id, { userId: 'u-starter', admin: false })).toMatchObject({ status: 'running', cancelRequestedBy: 'u-starter' });
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(false);
      await governed.idle();
      const stoppedAfterMs = performance.now() - cancelledAt;

      expect(evolver.calls[0]?.options.signal?.aborted).toBe(true);
      expect(stoppedAfterMs).toBeLessThan(CHECK_MS * 10);
      expect(cycles.findInOrg(cycle.id, ORG)).toMatchObject({ status: 'cancelled', costUsd: 0.03, error: 'cancelled by u-starter' });
      expect(store.list(ORG, { limit: 10 })).toEqual([expect.objectContaining({ actorId: 'u-starter', action: 'self-evolve.cancelled', costUsd: 0.03 })]);
      await other.stop();
    });

    it('answers the cancel route: the cycle for the starter or an admin, 403 for anyone else, 404 for an unknown cycle', async () => {
      const cycle = await startHeld('u-test');
      let role: OrgRole = 'editor';
      let userId = 'u-other';
      const app = Fastify({ logger: false });
      app.addHook('onRequest', async (request) => { request.orgContext = testOrgContext(ORG, role, userId); });
      registerSelfEvolveRoutes(app, governed);
      await app.ready();
      const cancel = (id: string) => app.inject({ method: 'POST', url: `/api/capabilities/${CAP}/self-evolve/cycles/${id}/cancel` });

      const forbidden = await cancel(cycle.id);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toMatchObject({ error: { code: 'SELF_EVOLVE_CANCEL_FORBIDDEN' } });
      expect((await cancel('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
      expect((await cancel('not-a-uuid')).statusCode).toBe(422);

      userId = 'u-test';
      role = 'viewer';
      const own = await cancel(cycle.id);
      expect(own.statusCode).toBe(200);
      expect(own.json()).toMatchObject({ cycle: { id: cycle.id, cancelRequestedBy: 'u-test' } });
      await governed.idle();
      expect((await cancel(cycle.id)).json()).toMatchObject({ cycle: { status: 'cancelled', error: 'cancelled by u-test' } });
      await app.close();
    });

    it('records the member who started a cycle through the run route', async () => {
      const app = Fastify({ logger: false });
      app.addHook('onRequest', async (request) => { request.orgContext = testOrgContext(ORG, 'editor', 'u-runner'); });
      registerSelfEvolveRoutes(app, governed);
      await app.ready();
      const run = await app.inject({ method: 'POST', url: `/api/capabilities/${CAP}/self-evolve/run`, payload: {} });
      expect(run.json()).toMatchObject({ cycle: { startedBy: 'u-runner' } });
      await app.close();
    });
  });

  describe('regression monitor', () => {
    let monitor: SelfEvolveMonitor;
    let traces: TraceRepo;
    let scores: TraceScoreRepo;

    beforeEach(() => {
      traces = new TraceRepo(db);
      scores = new TraceScoreRepo(db);
      monitor = new SelfEvolveMonitor({ config, capabilities, releases, scores, cycles: service, logger: silentLogger, now: () => Date.now() });
    });

    function recordLiveScores(values: Array<number | null>): void {
      for (const value of values) {
        const run = traces.startRun({ organizationId: ORG, name: 'live', attributes: { manifestHash: computeManifestHashFromJson(releaseManifest) } });
        scores.record({ traceRunId: run.id, evaluator: 'llm-judge', name: 'judge_score', value });
      }
    }

    it('starts a regression cycle when the live judge mean drops below the minimum score', async () => {
      recordLiveScores([0.4, 0.5, 0.6, 0.5, 0.45]);
      await monitor.poll();
      await service.idle();
      expect(service.state(CAP, ORG)?.lastCycle?.trigger).toBe('regression');
    });

    it('waits for enough samples and ignores judge failures', async () => {
      recordLiveScores([0.1, 0.1, 0.1, 0.1, null, null]);
      await monitor.poll();
      expect(evolver.calls).toHaveLength(0);
    });

    it('leaves a release that meets the minimum score alone', async () => {
      recordLiveScores([0.9, 0.85, 0.95, 0.9, 0.88]);
      await monitor.poll();
      expect(evolver.calls).toHaveLength(0);
    });

    it('does nothing while the server switch is off', async () => {
      config.selfEvolve.enabled = false;
      recordLiveScores([0.1, 0.1, 0.1, 0.1, 0.1]);
      await monitor.poll();
      expect(evolver.calls).toHaveLength(0);
    });
  });

  describe('schedule handler', () => {
    function scheduleFor(releaseId: string): Schedule {
      return { id: 'sched-1', workspaceId: `ws-${ORG}`, releaseId, kind: 'self-evolve', cron: '0 * * * *', webhookPath: '', nextFireAt: '', lastFireAt: null, firedCount: 0, enabled: true, createdAt: '', createdBy: 'tester' };
    }

    function handler() {
      return buildSelfEvolveScheduleHandler({ workspaces: new WorkspaceRepo(db), releases, cycles: service, logger: silentLogger });
    }

    it("starts a scheduled cycle for the capability of the schedule's release", async () => {
      const releaseId = releases.findActiveByCapabilityAndEnv(CAP, 'prod')[0]!.id;
      await handler()(scheduleFor(releaseId));
      await service.idle();
      expect(service.state(CAP, ORG)?.lastCycle?.trigger).toBe('schedule');
    });

    it('skips quietly during the cooldown and fails loudly when misconfigured', async () => {
      const releaseId = releases.findActiveByCapabilityAndEnv(CAP, 'prod')[0]!.id;
      await handler()(scheduleFor(releaseId));
      await service.idle();
      await expect(handler()(scheduleFor(releaseId))).resolves.toBeUndefined();
      expect(evolver.calls).toHaveLength(1);

      capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: false });
      await expect(handler()(scheduleFor(releaseId))).rejects.toThrow(/not enabled for this capability/);
      await expect(handler()(scheduleFor('missing-release'))).rejects.toThrow(/no longer exists/);
    });
  });

  describe('routes', () => {
    let app: FastifyInstance;

    beforeEach(async () => {
      app = Fastify({ logger: false });
      app.addHook('onRequest', async (request) => {
        request.orgContext = testOrgContext(ORG, 'editor');
      });
      registerSelfEvolveRoutes(app, service);
      await app.ready();
    });

    afterEach(() => app.close());

    it('lets only admins and editors start a cycle, which spends money', async () => {
      const restricted = Fastify({ logger: false });
      let role: OrgRole = 'approver';
      restricted.addHook('onRequest', async (request) => { request.orgContext = testOrgContext(ORG, role); });
      registerSelfEvolveRoutes(restricted, service);
      await restricted.ready();
      for (const next of ['approver', 'viewer'] as const) {
        role = next;
        expect((await restricted.inject({ method: 'POST', url: `/api/capabilities/${CAP}/self-evolve/run`, payload: {} })).statusCode).toBe(403);
        expect((await restricted.inject({ method: 'POST', url: '/api/self-evolve/run', payload: { capabilityId: CAP } })).statusCode).toBe(403);
      }
      await restricted.close();
      expect(evolver.calls).toHaveLength(0);
    });

    it('starts no cycle and spends nothing when a precondition of the capability does not pass, answering 409 on both run paths', async () => {
      const preconditions = refusingPreconditions();
      const gated = new SelfEvolveService({ config, capabilities, releases, datasets, cycles, evolver, logger: silentLogger, now: () => now, preconditions });
      expect(await gated.start(CAP, ORG, 'regression')).toEqual({ ok: false, refusal: { kind: 'precondition_failed', refusal: PRECONDITION_FAILED_BODY.error } });
      const gatedApp = Fastify({ logger: false });
      gatedApp.addHook('onRequest', async (request) => { request.orgContext = testOrgContext(ORG, 'editor', 'u-runner'); });
      registerSelfEvolveRoutes(gatedApp, gated);
      await gatedApp.ready();
      for (const [url, payload] of [[`/api/capabilities/${CAP}/self-evolve/run`, {}], ['/api/self-evolve/run', { capabilityId: CAP }]] as const) {
        const response = await gatedApp.inject({ method: 'POST', url, payload });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual(PRECONDITION_FAILED_BODY);
      }
      await gatedApp.close();
      expect(preconditions.requests).toEqual([
        { organizationId: ORG, capabilityId: CAP, actorId: null },
        { organizationId: ORG, capabilityId: CAP, actorId: 'u-runner' },
        { organizationId: ORG, capabilityId: CAP, actorId: 'u-runner' },
      ]);
      expect(evolver.calls).toHaveLength(0);
      expect(cycles.latest(CAP, ORG)).toBeNull();
    });

    it('accepts a run with 202 and reports its outcome on both state paths and in history', async () => {
      evolver.result = evolution({ passed: false, scores: [0.5, 0.7], proposal: { id: 'prop-1', candidateHash: 'cand-1' } });
      const run = await app.inject({ method: 'POST', url: `/api/capabilities/${CAP}/self-evolve/run`, payload: {} });
      expect(run.statusCode).toBe(202);
      expect(run.json()).toMatchObject({ cycle: { status: 'running', trigger: 'manual' } });
      await service.idle();

      for (const url of [`/api/capabilities/${CAP}/self-evolve`, `/api/self-evolve/${CAP}/state`]) {
        const state = await app.inject({ method: 'GET', url });
        expect(state.statusCode).toBe(200);
        expect(state.json()).toMatchObject({ status: 'proposed', lastProposalId: 'prop-1', cycleCount: 1 });
      }
      const history = await app.inject({ method: 'GET', url: `/api/capabilities/${CAP}/self-evolve/cycles?limit=5` });
      expect(history.json()).toMatchObject({ cycles: [{ status: 'proposed', proposalId: 'prop-1' }] });
    });

    it('answers a cooldown with 429 and Retry-After', async () => {
      await app.inject({ method: 'POST', url: '/api/self-evolve/run', payload: { capabilityId: CAP } });
      await service.idle();
      const again = await app.inject({ method: 'POST', url: '/api/self-evolve/run', payload: { capabilityId: CAP } });
      expect(again.statusCode).toBe(429);
      expect(again.headers['retry-after']).toBe('600');
      expect(again.json()).toMatchObject({ error: { code: 'SELF_EVOLVE_COOLDOWN' } });
    });

    it('maps refusals to their error codes', async () => {
      config.selfEvolve.enabled = false;
      const disabled = await app.inject({ method: 'POST', url: `/api/capabilities/${CAP}/self-evolve/run`, payload: {} });
      expect(disabled.statusCode).toBe(409);
      expect(disabled.json()).toMatchObject({ error: { code: 'SELF_EVOLVE_DISABLED' } });

      const missing = await app.inject({ method: 'GET', url: '/api/capabilities/unknown-cap/self-evolve' });
      expect(missing.statusCode).toBe(404);
    });
  });
});
