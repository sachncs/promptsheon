import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig, Manifest, OrgRole, Schedule } from '@promptsheon/shared';
import type { EvolutionOptions, EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { SELF_EVOLVE_STALE_AFTER_MS, SELF_EVOLVE_STOPPED_ERROR, SelfEvolveService, type CycleEvolver } from '../src/application/self-evolve-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { SelfEvolveCycleRepo } from '../src/repos/self-evolve-cycle.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { registerAutonomyRoutes } from '../src/routes/autonomy.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { buildSelfEvolveScheduleHandler } from '../src/scheduler/self-evolve-schedule.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-a';
const OTHER = 'org-b';
const CAP = 'cap-a';
const T0 = Date.parse('2026-06-01T00:00:00Z');
const MINUTE = 60_000;
const silentLogger = { info: () => undefined, error: () => undefined };

describe('autonomy', () => {
  let db: Database.Database;
  let now: number;
  let store: DecisionStore;
  let governor: AutonomyGovernor;

  beforeEach(() => {
    db = buildTestDb();
    now = T0;
    store = new DecisionStore(db, () => new Date(now));
    governor = new AutonomyGovernor({ store, audit: new AuditChain(db, false), now: () => new Date(now) });
  });

  afterEach(() => db.close());

  const auditActions = () => (db.prepare('SELECT action FROM audit_entries ORDER BY rowid').all() as Array<{ action: string }>).map((row) => row.action);
  const allowEvolving = (caps: { maxActionsPerDay?: number; maxSpendUsdPerDay?: number } = {}) =>
    governor.configure(ORG, 'u-admin', { level: 'propose', maxActionsPerDay: caps.maxActionsPerDay ?? 20, maxSpendUsdPerDay: caps.maxSpendUsdPerDay ?? 5 });
  const platformAction = (costUsd = 0) =>
    governor.recordPlatform(ORG, { actorId: 'self-evolve', action: 'self-evolve.started', subjectKind: 'capability', subjectId: CAP, reason: 'r', evidence: {}, costUsd });

  describe('governor', () => {
    it('lets an organization that never chose a level be observed, and nothing more', () => {
      expect(governor.settings(ORG)).toMatchObject({ level: 'observe', halted: false });
      expect(governor.permit(ORG, 'observe')).toEqual({ ok: true, level: 'observe' });
      expect(governor.permit(ORG, 'evolve')).toEqual({ ok: false, refusal: { kind: 'level', level: 'observe', required: 'propose' } });
      expect(governor.permit(ORG, 'promote')).toMatchObject({ ok: false, refusal: { kind: 'level' } });
    });

    it('allows each action only from its level up, and records who changed the level', () => {
      governor.configure(ORG, 'u-admin', { level: 'auto-canary', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 });
      expect(governor.permit(ORG, 'evolve').ok).toBe(true);
      expect(governor.permit(ORG, 'canary').ok).toBe(true);
      expect(governor.permit(ORG, 'promote')).toMatchObject({ ok: false, refusal: { kind: 'level', required: 'auto-promote' } });

      const [decision] = store.list(ORG, { limit: 10 });
      expect(decision).toMatchObject({ actorKind: 'person', actorId: 'u-admin', action: 'autonomy.configured', subjectId: ORG, autonomyLevel: null });
      expect(auditActions()).toContain('autonomy.configured');
      // Another organization is untouched.
      expect(governor.permit(OTHER, 'evolve').ok).toBe(false);
      expect(store.list(OTHER, { limit: 10 })).toEqual([]);
    });

    it('stops every autonomous action while the kill switch is on, and releasing it clears the backoff', () => {
      allowEvolving();
      governor.complete(ORG, platformAction().id, { succeeded: false, costUsd: 0.1, outcome: { status: 'failed' } });
      governor.setHalted(ORG, 'u-admin', true, 'investigating a bad proposal');

      expect(governor.permit(ORG, 'observe')).toEqual({ ok: false, refusal: { kind: 'halted', reason: 'investigating a bad proposal' } });
      expect(governor.permit(ORG, 'evolve')).toMatchObject({ ok: false, refusal: { kind: 'halted' } });

      governor.setHalted(ORG, 'u-admin', false, 'fixed');
      expect(governor.settings(ORG)).toMatchObject({ halted: false, haltReason: null, consecutiveFailures: 0, backoffUntil: null });
      expect(governor.permit(ORG, 'evolve').ok).toBe(true);
      expect(auditActions()).toEqual(expect.arrayContaining(['autonomy.halted', 'autonomy.resumed', 'decision.completed']));
    });

    it("caps the autonomous actions per day, counting only the platform's own", () => {
      allowEvolving({ maxActionsPerDay: 2 });
      governor.recordPerson(ORG, 'u-1', { action: 'mutation.approved', subjectKind: 'mutation-proposal', subjectId: 'p', reason: 'r', evidence: {} });
      for (let index = 0; index < 2; index += 1) {
        expect(governor.permit(ORG, 'evolve').ok).toBe(true);
        platformAction();
      }
      expect(governor.permit(ORG, 'evolve')).toEqual({ ok: false, refusal: { kind: 'action-cap', limit: 2 } });

      now += 24 * 60 * MINUTE + 1;
      expect(governor.permit(ORG, 'evolve').ok).toBe(true);
    });

    it('counts scheduled work toward the caps only while the organization chooses so; its own actions always count', () => {
      const scheduledWork = (costUsd: number) =>
        governor.recordScheduled(ORG, { actorId: 'schedule:s-1', action: 'schedule.evaluation', subjectKind: 'release', subjectId: 'rel', reason: 'r', evidence: {}, costUsd });
      allowEvolving({ maxActionsPerDay: 2, maxSpendUsdPerDay: 1 });
      expect(governor.settings(ORG).countScheduledWork).toBe(true);
      scheduledWork(0.6);
      scheduledWork(0.3);
      expect(governor.usage(ORG)).toMatchObject({ actions: 2, spentUsd: expect.closeTo(0.9, 9) });
      expect(governor.permit(ORG, 'evolve')).toEqual({ ok: false, refusal: { kind: 'action-cap', limit: 2 } });

      governor.configure(ORG, 'u-admin', { level: 'propose', maxActionsPerDay: 2, maxSpendUsdPerDay: 1, countScheduledWork: false });
      expect(governor.usage(ORG)).toMatchObject({ actions: 0, spentUsd: 0 });
      expect(governor.permit(ORG, 'evolve', 0.9).ok).toBe(true);
      platformAction(0.5);
      platformAction();
      expect(governor.permit(ORG, 'evolve')).toEqual({ ok: false, refusal: { kind: 'action-cap', limit: 2 } });

      // A change that leaves the choice out keeps it.
      allowEvolving({ maxActionsPerDay: 2, maxSpendUsdPerDay: 1 });
      expect(governor.settings(ORG).countScheduledWork).toBe(false);
      expect(store.list(ORG, { subjectKind: 'release', limit: 5 }).every((decision) => decision.scheduled && decision.actorKind === 'platform')).toBe(true);
    });

    it('caps the spend per day, reserving what an action may spend before it starts', () => {
      allowEvolving({ maxSpendUsdPerDay: 1 });
      expect(governor.permit(ORG, 'evolve', 1.01)).toMatchObject({ ok: false, refusal: { kind: 'spend-cap', limitUsd: 1, spentUsd: 0 } });
      const action = platformAction(0.8);
      expect(governor.permit(ORG, 'evolve', 0.5)).toMatchObject({ ok: false, refusal: { kind: 'spend-cap', spentUsd: 0.8 } });

      // Once the action ends, only what it really spent counts.
      governor.complete(ORG, action.id, { succeeded: true, costUsd: 0.2, outcome: { status: 'healthy' } });
      expect(governor.permit(ORG, 'evolve', 0.5).ok).toBe(true);
      expect(store.list(ORG, { subjectKind: 'capability', limit: 1 })[0]).toMatchObject({ costUsd: 0.2, evidence: { outcome: { status: 'healthy' } } });
    });

    it('backs off after failures, doubling each time, and a success clears it', () => {
      allowEvolving();
      const fail = () => governor.complete(ORG, platformAction().id, { succeeded: false, costUsd: 0, outcome: { status: 'failed' } });
      fail();
      expect(governor.permit(ORG, 'evolve')).toEqual({ ok: false, refusal: { kind: 'backoff', until: new Date(T0 + 5 * MINUTE).toISOString() } });
      now += 5 * MINUTE;
      expect(governor.permit(ORG, 'evolve').ok).toBe(true);
      fail();
      expect(governor.permit(ORG, 'evolve')).toMatchObject({ refusal: { kind: 'backoff', until: new Date(now + 10 * MINUTE).toISOString() } });

      now += 10 * MINUTE;
      governor.complete(ORG, platformAction().id, { succeeded: true, costUsd: 0, outcome: { status: 'healthy' } });
      expect(governor.settings(ORG)).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    });

    it("will not complete another organization's decision", () => {
      allowEvolving();
      const action = platformAction(0.5);
      expect(store.complete(OTHER, action.id, 0, { status: 'forged' })).toBe(false);
      expect(store.list(ORG, { subjectKind: 'capability', limit: 1 })[0]).toMatchObject({ costUsd: 0.5, evidence: {} });
    });
  });

  describe('routes', () => {
    let app: FastifyInstance | undefined;

    async function appAs(role: OrgRole, orgId = ORG): Promise<FastifyInstance> {
      const instance = Fastify({ logger: false });
      registerErrorHandler(instance);
      instance.addHook('onRequest', async (request) => { request.orgContext = testOrgContext(orgId, role, `u-${role}`); });
      registerAutonomyRoutes(instance, { governor, decisions: store });
      await instance.ready();
      app = instance;
      return instance;
    }

    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it('lets only admins change the level or pull the kill switch', async () => {
      for (const role of ['editor', 'approver', 'viewer'] as const) {
        const instance = await appAs(role);
        expect((await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'auto-promote', maxActionsPerDay: 5, maxSpendUsdPerDay: 1 } })).statusCode).toBe(403);
        expect((await instance.inject({ method: 'POST', url: '/api/autonomy/halt', payload: { reason: 'x' } })).statusCode).toBe(403);
        expect((await instance.inject({ method: 'GET', url: '/api/autonomy' })).json()).toMatchObject({ level: 'observe' });
        await instance.close();
      }
      expect(governor.settings(ORG)).toMatchObject({ level: 'observe', halted: false });
    });

    it("validates changes and records them as the admin's decisions", async () => {
      const instance = await appAs('admin');
      const invalid = await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'unbounded', maxActionsPerDay: 5, maxSpendUsdPerDay: 1 } });
      expect(invalid.statusCode).toBe(422);
      expect(invalid.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      expect((await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: -1, maxSpendUsdPerDay: 1 } })).statusCode).toBe(422);

      expect((await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1, countScheduledWork: 'no' } })).statusCode).toBe(422);

      const set = await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1 } });
      expect(set.json()).toMatchObject({ level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1, countScheduledWork: true, updatedBy: 'u-admin' });
      const uncounted = await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1, countScheduledWork: false } });
      expect(uncounted.json()).toMatchObject({ countScheduledWork: false });
      expect((await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1, canaryRotationNeedsAutoPromote: 1 } })).statusCode).toBe(422);
      expect(uncounted.json()).toMatchObject({ canaryRotationNeedsAutoPromote: false });
      const gated = await instance.inject({ method: 'PUT', url: '/api/autonomy', payload: { level: 'propose', maxActionsPerDay: 5, maxSpendUsdPerDay: 1, canaryRotationNeedsAutoPromote: true } });
      expect(gated.json()).toMatchObject({ canaryRotationNeedsAutoPromote: true, countScheduledWork: false });
      now += 1000;
      const halted = await instance.inject({ method: 'POST', url: '/api/autonomy/halt', payload: { reason: 'pause for the audit' } });
      expect(halted.json()).toMatchObject({ halted: true, haltReason: 'pause for the audit', level: 'propose' });

      const listed = await instance.inject({ method: 'GET', url: '/api/decisions?subjectKind=organization' });
      expect(listed.json().items.map((item: { action: string; actorId: string }) => `${item.action}:${item.actorId}`)).toEqual(['autonomy.halted:u-admin', 'autonomy.configured:u-admin', 'autonomy.configured:u-admin', 'autonomy.configured:u-admin']);
    });

    it("reports what the platform did on its own in the caps' window, never a person's decisions", async () => {
      allowEvolving();
      platformAction(0.25);
      platformAction(0.5);
      const instance = await appAs('viewer');
      expect((await instance.inject({ method: 'GET', url: '/api/autonomy' })).json()).toMatchObject({ level: 'propose', usage: { actions: 2, spentUsd: 0.75, windowHours: 24 } });
      now += 24 * 60 * 60 * 1000 + 1;
      expect((await instance.inject({ method: 'GET', url: '/api/autonomy' })).json()).toMatchObject({ usage: { actions: 0, spentUsd: 0 } });
    });

    it('shows an organization only its own decisions and settings', async () => {
      allowEvolving();
      platformAction(0.25);
      const instance = await appAs('viewer', OTHER);
      expect((await instance.inject({ method: 'GET', url: '/api/decisions' })).json()).toEqual({ items: [] });
      expect((await instance.inject({ method: 'GET', url: '/api/autonomy' })).json()).toMatchObject({ level: 'observe', usage: { actions: 0, spentUsd: 0 } });
    });
  });

  describe('self-evolve under autonomy', () => {
    let evolver: ScriptedEvolver;
    let service: SelfEvolveService;
    let releases: ReleaseRepo;
    const config: Pick<AppConfig, 'selfEvolve'> = { selfEvolve: { enabled: true, defaultCooldownSec: 0, maxConcurrent: 2, cycleBudgetUsd: 0.5 } };

    beforeEach(() => {
      seedCapability(db);
      const capabilities = new CapabilityRepo(db);
      capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: true, selfEvolveMinScore: 0.8, selfEvolveMaxRevisions: 5, selfEvolveCooldownSec: 0, selfEvolveTargetEnv: 'prod' });
      releases = new ReleaseRepo(db);
      const release = releases.create({ capabilityId: CAP, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(buildLeafManifest()), environment: 'prod' });
      releases.updateStatusInOrg(release.id, ORG, 'active');
      evolver = new ScriptedEvolver();
      service = new SelfEvolveService({
        config, capabilities, releases, datasets: new DatasetRepo(db), cycles: new SelfEvolveCycleRepo(db, () => now), evolver, logger: silentLogger, governor, decisions: store, now: () => now,
      });
    });

    it('does not let the platform start a cycle on its own below the propose level, and spends nothing', async () => {
      expect(await service.start(CAP, ORG, 'regression')).toEqual({ ok: false, refusal: { kind: 'autonomy', reason: "the organization's autonomy level is observe; this needs propose" } });
      expect(evolver.calls).toBe(0);
      expect(service.state(CAP, ORG)?.status).toBe('idle');
    });

    it('records a cycle the platform started, reserving its budget, then what it spent and how it ended', async () => {
      allowEvolving();
      evolver.result = evolution(0.12);
      evolver.hold();
      expect((await service.start(CAP, ORG, 'regression')).ok).toBe(true);
      const [started] = store.list(ORG, { subjectKind: 'capability', limit: 5 });
      expect(started).toMatchObject({ actorKind: 'platform', actorId: 'self-evolve', action: 'self-evolve.started', autonomyLevel: 'propose', costUsd: 0.5 });
      expect(started?.reason).toMatch(/fell below 0.8/);

      evolver.release();
      await service.idle();
      const [completed] = store.list(ORG, { subjectKind: 'capability', limit: 5 });
      expect(completed).toMatchObject({ id: started?.id, costUsd: 0.12, evidence: { trigger: 'regression', outcome: { status: 'no_improvement' } } });
      expect(governor.settings(ORG).consecutiveFailures).toBe(0);
    });

    it('backs off after a cycle fails, but never governs a cycle a person started', async () => {
      allowEvolving();
      evolver.fail = true;
      expect((await service.start(CAP, ORG, 'schedule')).ok).toBe(true);
      await service.idle();
      expect(await service.start(CAP, ORG, 'regression')).toMatchObject({ ok: false, refusal: { kind: 'autonomy', reason: expect.stringMatching(/backing off/) } });

      governor.setHalted(ORG, 'u-admin', true, 'stop');
      evolver.fail = false;
      expect((await service.start(CAP, ORG, 'manual')).ok).toBe(true);
      await service.idle();
      expect(store.list(ORG, { subjectKind: 'capability', limit: 5 })).toHaveLength(1);
    });

    it('completes the decision of a cycle whose server stopped as failed, keeping the budget it reserved', async () => {
      allowEvolving();
      evolver.hang = true;
      expect((await service.start(CAP, ORG, 'regression')).ok).toBe(true);

      // The server running the cycle stopped beating; a live one reconciles it.
      now += SELF_EVOLVE_STALE_AFTER_MS + 1;
      expect(service.reconcileInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toHaveLength(1);

      const [decision] = store.list(ORG, { subjectKind: 'capability', limit: 5 });
      expect(decision).toMatchObject({ action: 'self-evolve.started', costUsd: 0.5, evidence: { outcome: { status: 'failed', error: SELF_EVOLVE_STOPPED_ERROR } } });
      expect(governor.settings(ORG).consecutiveFailures).toBe(1);
      expect(auditActions()).toContain('decision.completed');
    });

    it('settles the decision of a cancelled cycle whose server stopped as cancelled, starting no backoff', async () => {
      allowEvolving();
      evolver.hang = true;
      expect((await service.start(CAP, ORG, 'regression')).ok).toBe(true);
      const cycleId = service.state(CAP, ORG)?.lastCycle?.id ?? '';
      // The cancel was asked for on another server, and the server running the cycle stopped before it saw it.
      db.prepare('UPDATE self_evolve_cycles SET cancel_requested_by = ?, cancel_requested_at = ? WHERE id = ?').run('u-admin', now, cycleId);

      now += SELF_EVOLVE_STALE_AFTER_MS + 1;
      expect(service.reconcileInterrupted(SELF_EVOLVE_STALE_AFTER_MS)).toEqual([expect.objectContaining({ status: 'cancelled' })]);

      const [decision] = store.list(ORG, { subjectKind: 'capability', limit: 5 });
      expect(decision).toMatchObject({ action: 'self-evolve.started', evidence: { outcome: { status: 'cancelled' } } });
      expect(governor.settings(ORG)).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    });

    it('lets a schedule skip quietly while the kill switch is on', async () => {
      allowEvolving();
      governor.setHalted(ORG, 'u-admin', true, 'stop');
      const releaseId = releases.findActiveByCapabilityAndEnv(CAP, 'prod')[0]!.id;
      const schedule: Schedule = { id: 's-1', workspaceId: `ws-${ORG}`, releaseId, kind: 'self-evolve', cron: '0 * * * *', webhookPath: '', nextFireAt: '', lastFireAt: null, firedCount: 0, enabled: true, createdAt: '', createdBy: 'tester' };
      const handler = buildSelfEvolveScheduleHandler({ workspaces: new WorkspaceRepo(db), releases, cycles: service, logger: silentLogger });
      await expect(handler(schedule)).resolves.toBeUndefined();
      expect(evolver.calls).toBe(0);
    });
  });
});

/** Evolver stand-in that returns a preset result, or throws when told to fail. */
class ScriptedEvolver implements CycleEvolver {
  calls = 0;
  fail = false;
  /** Never returns, as a cycle whose server stopped mid-run. */
  hang = false;
  result: EvolutionResult = evolution(0.01);
  /** While set, each run waits for {@link release}, so a test reads the cycle while it runs. */
  private held: Promise<void> | null = null;
  private releaseHeld: () => void = () => undefined;

  hold(): void {
    this.held = new Promise((resolve) => { this.releaseHeld = resolve; });
  }

  release(): void {
    this.releaseHeld();
    this.held = null;
  }

  async evolve(_hash: string, _manifest: Manifest, _options: EvolutionOptions): Promise<EvolutionResult> {
    this.calls += 1;
    if (this.held) await this.held;
    if (this.hang) return new Promise<EvolutionResult>(() => undefined);
    if (this.fail) throw new Error('judge unavailable');
    return this.result;
  }
}

/** A run that found nothing better than the release. */
function evolution(cost: number): EvolutionResult {
  return {
    passed: false, manifestHash: 'h0', bestScore: 0.5, bestManifestHash: 'h0', iterations: 1, totalCost: cost,
    history: [{ iteration: 1, manifestHash: 'h0', score: 0.5, cost, revised: false, timestamp: '2026-06-01T00:00:00Z' }],
    pendingApproval: false, proposals: [],
  };
}

function seedCapability(db: Database.Database): void {
  db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, '2026-01-01', '2026-01-01')`).run(`ws-${ORG}`, ORG);
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', '2026-01-01', '2026-01-01')`).run(`proj-${ORG}`, `ws-${ORG}`);
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', '2026-01-01', '2026-01-01')`).run(CAP, `proj-${ORG}`);
}
