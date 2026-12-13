import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CasStore, type AppConfig, type MutationKind, type MutationProposal, type MutationRisk, type Release } from '@promptsheon/shared';
import {
  AUTO_CANARY_PERCENT,
  AUTO_RELEASE_ACTIONS,
  AUTO_RELEASE_LEASE_KEY,
  AutoReleaseService,
  PLATFORM_REVIEWER,
  type AutoReleaseServiceDeps,
} from '../src/application/auto-release-service.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import { MutationPromotionService } from '../src/application/mutation-promotion-service.js';
import { releaseManifestHash, signedReleaseMessage } from '../src/application/release-signing.js';
import { AuditChain } from '../src/audit/chain.js';
import { buildReleaseService } from '../src/composition.js';
import type { AutonomyLevel, DecisionRecord } from '../src/repos/decisions.js';
import { buildRepos } from '../src/repos/factory.js';
import { computeManifestHashFromJson } from '../src/repos/manifest.js';
import { AutoReleaseMonitor } from '../src/scheduler/auto-release-monitor.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest } from './helpers/manifest.js';

type Repos = ReturnType<typeof buildRepos>;

const MINUTE = 60_000;
const SOAK_MS = 60 * MINUTE;
const MIN_SAMPLES = 5;
/** Graded cases in each evaluation, enough for the minimum sample. */
const CASES = 6;
const PEOPLE = ['person-1', 'person-2'] as const;
const silent = { info: () => undefined, error: () => undefined };

/** One organization with a self-evolving capability, its active release and the platform's evaluated proposal. */
interface World {
  org: string;
  cap: string;
  datasetId: string;
  caseIds: string[];
  active: Release;
  proposal: MutationProposal;
}

describe('auto-release', () => {
  let db: Database.Database;
  let repos: Repos;
  let audit: AuditChain;
  let cas: CasStore;
  let casDir: string;
  let governor: AutonomyGovernor;
  let rollback: CanaryRollbackService;
  let elapsedMs: number;
  let runsRecorded: number;

  beforeEach(async () => {
    db = buildTestDb();
    repos = buildRepos(db);
    audit = new AuditChain(db, false);
    casDir = await mkdtemp(join(tmpdir(), 'auto-release-cas-'));
    cas = new CasStore(casDir);
    await cas.init();
    governor = new AutonomyGovernor({ store: repos.decisions, audit });
    rollback = new CanaryRollbackService(repos.release, repos.eval, audit);
    elapsedMs = 0;
    runsRecorded = 0;
  });

  afterEach(async () => {
    db.close();
    await rm(casDir, { recursive: true, force: true });
  });

  function buildService(overrides: Partial<AutoReleaseServiceDeps> = {}): AutoReleaseService {
    return new AutoReleaseService({
      capabilities: repos.capability,
      cycles: repos.selfEvolveCycle,
      proposals: repos.mutationProposal,
      promotion: new MutationPromotionService(repos.mutationProposal, cas, repos.manifest, repos.release),
      releases: repos.release,
      releaseService: buildReleaseService(repos, audit),
      canaryHealth: rollback,
      evaluations: repos.eval,
      alerts: repos.alert,
      decisions: repos.decisions,
      governor,
      lease: repos.evolutionLease,
      logger: silent,
      minSoakMs: SOAK_MS,
      minSamples: MIN_SAMPLES,
      now: () => Date.now() + elapsedMs,
      ...overrides,
    });
  }

  function setLevel(org: string, level: AutonomyLevel, maxActionsPerDay = 20): void {
    governor.configure(org, 'admin', { level, maxActionsPerDay, maxSpendUsdPerDay: 5 });
  }

  /** Records a finished evaluation of a release, executed by the product, with one result per case. */
  function evaluate(world: World, releaseId: string, outcomes: boolean[], score: number): void {
    const run = repos.eval.createRun({ releaseId, datasetId: world.datasetId, scorer: 'deterministic', source: 'release' }, world.org)!;
    // Runs recorded within one millisecond would tie for newest; each later one is strictly newer.
    runsRecorded += 1;
    db.prepare('UPDATE eval_runs SET started_at = ? WHERE id = ?').run(new Date(Date.parse('2026-01-01T00:00:00Z') + runsRecorded * 1000).toISOString(), run.id);
    outcomes.forEach((passed, seq) => {
      repos.eval.addResult({ runId: run.id, caseId: world.caseIds[seq] ?? null, seq, passed, actual: '', error: '', latencyMs: 1 });
    });
    const passed = outcomes.filter(Boolean).length;
    repos.eval.updateRun(run.id, { status: score >= 0.7 ? 'passed' : 'failed', score, passed, failed: outcomes.length - passed, total: outcomes.length });
  }

  async function seedWorld(
    suffix: string,
    proposalOverrides: { mutationKind?: MutationKind; risk?: MutationRisk; candidateScore?: number; authorType?: 'human' | 'system'; org?: string } = {},
  ): Promise<World> {
    const org = proposalOverrides.org ?? `org-${suffix}`;
    const cap = `cap-${suffix}`;
    db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')").run(org, suffix, suffix);
    db.prepare("INSERT INTO workspaces (id, name, organization, created_at, updated_at, org_id) VALUES (?, ?, ?, 'now', 'now', ?)").run(`ws-${suffix}`, suffix, suffix, org);
    db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(`proj-${suffix}`, `ws-${suffix}`, suffix);
    db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', 'now', 'now')").run(cap, `proj-${suffix}`, suffix);
    repos.capability.updateInOrg(cap, org, { selfEvolveEnabled: true, selfEvolveTargetEnv: 'prod' });

    const dataset = repos.dataset.create({ capabilityId: cap, name: `golden-${suffix}` });
    const caseIds = Array.from({ length: CASES }, (_, i) => repos.dataset.addCase(dataset.id, { inputs: `{"q":${i}}`, expected: '"a"' }).id);

    const source = buildLeafManifest({ id: `m-${suffix}`, prompt: { systemPrompt: 'old', userTemplate: '{{input}}' }, metadata: { capabilityId: cap } });
    const created = repos.release.create({ capabilityId: cap, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(source), environment: 'prod' });
    repos.release.updateStatusInOrg(created.id, org, 'active');
    const active = repos.release.findByIdInOrg(created.id, org)!;
    const world: World = { org, cap, datasetId: dataset.id, caseIds, active, proposal: undefined as never };
    evaluate(world, active.id, Array.from({ length: CASES }, () => true), 0.8);

    const candidate = { ...source, prompt: { systemPrompt: `better ${suffix}`, userTemplate: '{{input}}' } };
    const candidateHash = await cas.writeObject({ type: 'blob', data: Buffer.from(JSON.stringify(candidate)) });
    const author = proposalOverrides.authorType ?? 'system';
    const filed = repos.mutationProposal.create({
      organizationId: org,
      sourceHash: computeManifestHashFromJson(active.manifest),
      candidateHash,
      mutationKind: proposalOverrides.mutationKind ?? 'prompt',
      changes: { path: 'prompt.systemPrompt', evaluation: { source: 'self-reported', baselineHoldoutScore: 0.5, candidateHoldoutScore: 0.8 } },
      rationale: 'clearer instructions',
      expectedOutcome: 'higher score',
      authorType: author,
      authorId: author === 'system' ? 'goal-evolver' : 'person-1',
      risk: proposalOverrides.risk ?? 'medium',
      confidence: 0.7,
    });
    repos.mutationProposal.recordEvaluation({
      id: filed.id, organizationId: org, baselineScore: 0.6, candidateScore: proposalOverrides.candidateScore ?? 0.9, passThreshold: 0.5,
      evaluationRunId: `suite-run-candidate-${suffix}`, baselineRunId: `suite-run-source-${suffix}`,
    });
    const cycle = repos.selfEvolveCycle.start({ organizationId: org, capabilityId: cap, trigger: 'observer', releaseId: active.id, sourceHash: filed.sourceHash });
    repos.selfEvolveCycle.finish(cycle.id, { status: 'proposed', proposalId: filed.id, candidateHash, baselineScore: 0.6, candidateScore: 0.9, costUsd: 0.1 });
    world.proposal = repos.mutationProposal.findInOrg(filed.id, org)!;
    return world;
  }

  const proposalOf = (world: World) => repos.mutationProposal.findInOrg(world.proposal.id, world.org)!;
  const releaseOf = (world: World) => {
    const id = proposalOf(world).promotedReleaseId;
    return id ? repos.release.findByIdInOrg(id, world.org) : null;
  };
  const platformDecisions = (org: string): DecisionRecord[] => repos.decisions.list(org, { limit: 100 }).filter((decision) => decision.actorKind === 'platform');
  const decisionOf = (org: string, action: string) => platformDecisions(org).find((decision) => decision.action === action);
  const votes = () => db.prepare('SELECT user_id AS userId, vote FROM manifest_approvals').all() as Array<{ userId: string; vote: string }>;

  /** Two people approve the release's manifest and an operator signs it; the evaluation is recorded separately. */
  function approveAndSign(world: World, release: Release, approvers: readonly string[] = PEOPLE): void {
    const hash = computeManifestHashFromJson(release.manifest);
    for (const person of approvers) {
      // Only a member currently holding the approver role counts toward the gate.
      db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, 'editor', 'now', 'now')").run(person, `${person}@local`, person);
      repos.membership.addOrgMember(world.org, person, 'approver');
      repos.manifest.upsertApproval(hash, world.org, person, 'approve');
    }
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = repos.signingKey.create({ organizationId: world.org, label: 'operator', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), createdBy: 'api' });
    const signedAt = new Date().toISOString();
    const signature = sign(null, signedReleaseMessage({ releaseId: release.id, manifestHash: releaseManifestHash(release.manifest), timestamp: signedAt }), privateKey).toString('base64');
    repos.release.attachSignatureInOrg({ releaseId: release.id, organizationId: world.org, signature, signedKeyId: key.id, signedAt });
  }

  /** Meets every release gate for the platform's release and evaluates it as healthy as the active release. */
  function meetGates(world: World, outcomes: boolean[] = Array.from({ length: CASES }, () => true), score = 0.9): Release {
    const release = releaseOf(world)!;
    approveAndSign(world, release);
    evaluate(world, release.id, outcomes, score);
    return release;
  }

  /** Runs passes until the platform's release is a canary: approval, then canary. */
  async function startCanary(service: AutoReleaseService, world: World): Promise<Release> {
    await service.pass();
    meetGates(world);
    await service.pass();
    const release = releaseOf(world)!;
    expect(release.status).toBe('canary');
    return release;
  }

  describe('levels', () => {
    it.each(['observe', 'propose'] as const)('does nothing at the %s level', async (level) => {
      const world = await seedWorld('a');
      setLevel(world.org, level);

      const report = await buildService().pass();

      expect(report.ran).toBe(true);
      expect(report.steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: expect.stringContaining('needs auto-canary') })]);
      expect(proposalOf(world)).toMatchObject({ status: 'proposed', reviewedBy: null, promotedReleaseId: null });
      expect(platformDecisions(world.org)).toEqual([]);
      expect(repos.release.findByCapabilityIdInOrg(world.cap, world.org)).toHaveLength(1);
    });

    it('at auto-canary approves as the platform, waits for people, starts a canary, and never promotes it', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-canary');
      const service = buildService();

      const first = await service.pass();

      // Approved as the platform, never as a person, and never a vote on the manifest.
      expect(proposalOf(world)).toMatchObject({ status: 'approved', reviewedBy: PLATFORM_REVIEWER });
      const release = releaseOf(world)!;
      expect(release).toMatchObject({ status: 'review', createdBy: PLATFORM_REVIEWER, environment: 'prod' });
      expect(votes()).toEqual([]);
      const approved = decisionOf(world.org, AUTO_RELEASE_ACTIONS.approved)!;
      expect(approved).toMatchObject({ actorKind: 'platform', autonomyLevel: 'auto-canary', subjectId: world.proposal.id });
      expect(approved.evidence['outcome']).toMatchObject({ status: 'awaiting-people', releaseId: release.id, waitingFor: 'insufficient approvers (0/2)' });
      expect(first.steps).toEqual([expect.objectContaining({ kind: 'approved', releaseId: release.id })]);

      // Without the people's gates nothing moves, and nothing more is recorded.
      const waiting = await service.pass();
      expect(waiting.steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: expect.stringContaining('insufficient approvers') })]);
      expect(releaseOf(world)?.status).toBe('review');
      expect(platformDecisions(world.org)).toHaveLength(1);

      meetGates(world);
      await service.pass();
      const canary = releaseOf(world)!;
      expect(canary).toMatchObject({ status: 'canary', canaryPercent: AUTO_CANARY_PERCENT });
      const started = decisionOf(world.org, AUTO_RELEASE_ACTIONS.canary)!;
      expect(started.evidence['outcome']).toBeUndefined();
      expect(repos.release.listTransitions(canary.id).map((transition) => transition.toStatus)).toEqual(['review', 'approved', 'canary', 'canary']);

      // Fully soaked and healthy, but the level stops at the canary.
      elapsedMs = SOAK_MS + MINUTE;
      const later = await service.pass();
      expect(later.steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: expect.stringContaining('needs auto-promote') })]);
      expect(releaseOf(world)?.status).toBe('canary');
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.promoted)).toBeUndefined();
    });

    it('at auto-promote promotes a canary that held up for the soak, retiring the release it replaces', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      const service = buildService();
      const canary = await startCanary(service, world);

      // Not before the soak ends.
      elapsedMs = SOAK_MS - MINUTE;
      expect((await service.pass()).steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: expect.stringContaining('59 of 60 minutes') })]);
      expect(releaseOf(world)?.status).toBe('canary');

      elapsedMs = SOAK_MS + MINUTE;
      const report = await service.pass();

      expect(report.steps).toEqual([expect.objectContaining({ kind: 'promoted', releaseId: canary.id })]);
      expect(repos.release.findByIdInOrg(canary.id, world.org)?.status).toBe('active');
      expect(repos.release.findByIdInOrg(world.active.id, world.org)?.status).toBe('rolled_back');
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.promoted)?.evidence['outcome']).toMatchObject({ status: 'active' });
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.canary)?.evidence['outcome']).toMatchObject({ status: 'active', promotedBy: 'platform' });
      // One decision per action, each counted against the daily cap.
      expect(platformDecisions(world.org).map((decision) => decision.action).sort()).toEqual(Object.values(AUTO_RELEASE_ACTIONS).sort());
      expect(governor.usage(world.org).actions).toBe(3);
      expect(governor.settings(world.org).consecutiveFailures).toBe(0);

      // Done: later passes leave it alone.
      expect((await service.pass()).steps).toEqual([]);
    });
  });

  describe('stopping rules', () => {
    it('does not promote a canary with too few compared cases, a lower score than the active release, or an alert raised during the soak', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      const service = buildService();
      await service.pass();
      const release = releaseOf(world)!;
      approveAndSign(world, release);
      evaluate(world, release.id, [true, true, true], 0.9);
      await service.pass();
      elapsedMs = SOAK_MS + MINUTE;

      expect((await service.pass()).steps[0]?.detail).toBe(`the canary has 3 of ${MIN_SAMPLES} compared cases`);

      evaluate(world, release.id, Array.from({ length: CASES }, () => true), 0.75);
      expect((await service.pass()).steps[0]?.detail).toBe("the canary scores 0.75 against the active release's 0.8");

      evaluate(world, release.id, Array.from({ length: CASES }, () => true), 0.9);
      const alert = repos.alert.createAlert(world.org, { ruleId: null, ruleName: 'error rate', severity: 'warning', message: 'errors' });
      expect((await service.pass()).steps[0]?.detail).toContain(`alert ${alert.id}`);
      expect(releaseOf(world)?.status).toBe('canary');
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.promoted)).toBeUndefined();

      repos.alert.resolveAlertInOrg(alert.id, world.org);
      expect((await service.pass()).steps[0]).toMatchObject({ kind: 'promoted' });
    });

    it('stops a pending promotion while the kill switch is on, and finishes it once released', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      const service = buildService();
      await startCanary(service, world);
      elapsedMs = SOAK_MS + MINUTE;
      governor.setHalted(world.org, 'admin', true, 'investigating');

      const halted = await service.pass();

      expect(halted.steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: 'autonomy is halted: investigating' })]);
      expect(releaseOf(world)?.status).toBe('canary');
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.promoted)).toBeUndefined();

      governor.setHalted(world.org, 'admin', false, 'resolved');
      expect((await service.pass()).steps[0]?.kind).toBe('promoted');
    });

    it('stops before approving anything while the kill switch is on', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      governor.setHalted(world.org, 'admin', true, 'freeze');

      await buildService().pass();

      expect(proposalOf(world).status).toBe('proposed');
      expect(platformDecisions(world.org)).toEqual([]);
    });

    it('closes a canary the rollback monitor rolled back as a failed decision and backs off', async () => {
      const world = await seedWorld('a');
      // A second capability of the same organization, whose proposal must wait out the backoff.
      const other = await seedWorld('b', { org: world.org });
      setLevel(world.org, 'auto-promote');
      const service = buildService();
      repos.capability.updateInOrg(other.cap, world.org, { selfEvolveEnabled: false });
      const canary = await startCanary(service, world);

      evaluate(world, canary.id, Array.from({ length: CASES }, () => false), 0.1);
      expect(rollback.assess(canary.id, world.org, 'system:canary-monitor').action).toBe('rolled_back');
      repos.capability.updateInOrg(other.cap, world.org, { selfEvolveEnabled: true });

      const report = await service.pass();

      expect(report.steps).toContainEqual(expect.objectContaining({ kind: 'closed', releaseId: canary.id }));
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.canary)?.evidence['outcome']).toMatchObject({ status: 'rolled-back' });
      expect(governor.settings(world.org)).toMatchObject({ consecutiveFailures: 1, backoffUntil: expect.any(String) });
      expect(report.steps).toContainEqual(expect.objectContaining({ proposalId: other.proposal.id, kind: 'waiting', detail: expect.stringContaining('backing off') }));
      expect(repos.mutationProposal.findInOrg(other.proposal.id, world.org)?.status).toBe('proposed');
    });

    it('respects the daily cap on autonomous actions', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote', 1);
      const service = buildService();

      await service.pass();
      meetGates(world);
      const capped = await service.pass();

      expect(capped.steps).toEqual([expect.objectContaining({ kind: 'waiting', detail: 'the daily cap of 1 autonomous actions is reached' })]);
      expect(releaseOf(world)?.status).toBe('review');
      expect(platformDecisions(world.org)).toHaveLength(1);
    });

    it('records a failed step with a safe reason and backs off', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-canary');
      const error = vi.fn();
      const promotion = new MutationPromotionService(repos.mutationProposal, cas, repos.manifest, repos.release);
      const service = buildService({
        logger: { info: () => undefined, error },
        promotion: { validate: (input) => promotion.validate(input), promote: () => Promise.reject(new Error('SQLITE_CONSTRAINT: secret internals')) },
      });

      const report = await service.pass();

      expect(report.steps).toEqual([expect.objectContaining({ kind: 'failed', detail: 'internal error; see the server log' })]);
      const outcome = decisionOf(world.org, AUTO_RELEASE_ACTIONS.approved)?.evidence['outcome'];
      expect(outcome).toEqual({ status: 'failed', error: 'internal error; see the server log' });
      expect(JSON.stringify(platformDecisions(world.org))).not.toContain('secret internals');
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ decisionId: expect.any(String) }), 'auto-release step failed');
      expect(governor.settings(world.org).consecutiveFailures).toBe(1);
      // One attempt per proposal: a failed approval is left for a person.
      governor.setHalted(world.org, 'admin', false, 'clear backoff');
      expect((await service.pass()).steps).toEqual([]);
    });
  });

  describe('people stay in charge', () => {
    it('never counts the platform toward the people the release gate requires, nor a rejection as an approval', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      const service = buildService();
      await service.pass();
      const release = releaseOf(world)!;
      approveAndSign(world, release, ['person-1']);
      repos.manifest.upsertApproval(computeManifestHashFromJson(release.manifest), world.org, 'person-2', 'reject');
      evaluate(world, release.id, Array.from({ length: CASES }, () => true), 0.9);

      for (let i = 0; i < 3; i++) await service.pass();

      expect(releaseOf(world)?.status).toBe('review');
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.canary)).toBeUndefined();
      expect(votes().map((vote) => vote.userId).sort()).toEqual(['person-1', 'person-2']);
    });

    it('never releases a proposal a person filed, even one a cycle claims', async () => {
      const world = await seedWorld('a', { authorType: 'human' });
      setLevel(world.org, 'auto-promote');

      expect((await buildService().pass()).steps).toEqual([]);
      expect(proposalOf(world)).toMatchObject({ status: 'proposed', promotedReleaseId: null });
      expect(platformDecisions(world.org)).toEqual([]);
    });

    it('never releases a system proposal no self-evolve cycle filed', async () => {
      const world = await seedWorld('a');
      db.prepare('UPDATE self_evolve_cycles SET proposal_id = NULL').run();
      setLevel(world.org, 'auto-promote');

      await buildService().pass();

      expect(proposalOf(world).status).toBe('proposed');
    });

    it.each([
      ['a permission change', { mutationKind: 'permission' as const }],
      ['a high-risk change', { risk: 'high' as const }],
      ['a candidate that only tied its source', { candidateScore: 0.6 }],
    ])('leaves %s for a person', async (_name, overrides) => {
      const world = await seedWorld('a', overrides);
      setLevel(world.org, 'auto-promote');

      await buildService().pass();

      expect(proposalOf(world).status).toBe('proposed');
      expect(platformDecisions(world.org)).toEqual([]);
    });

    it('leaves a proposal whose source is no longer the active release', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-promote');
      repos.release.updateStatusInOrg(world.active.id, world.org, 'rolled_back');

      await buildService().pass();

      expect(proposalOf(world).status).toBe('proposed');
    });

    it('closes its canary decision when a person promotes the canary first', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-canary');
      const service = buildService();
      const canary = await startCanary(service, world);
      buildReleaseService(repos, audit).transition({ releaseId: canary.id, organizationId: world.org, actorId: 'api', to: 'active' });

      expect((await service.pass()).steps).toEqual([expect.objectContaining({ kind: 'closed' })]);
      expect(decisionOf(world.org, AUTO_RELEASE_ACTIONS.canary)?.evidence['outcome']).toMatchObject({ status: 'active', promotedBy: 'person' });
    });
  });

  describe('isolation and concurrency', () => {
    it('acts on each organization only within its own autonomy', async () => {
      const a = await seedWorld('a');
      const b = await seedWorld('b');
      setLevel(a.org, 'auto-canary');
      setLevel(b.org, 'propose');

      await buildService().pass();

      expect(proposalOf(a).status).toBe('approved');
      expect(proposalOf(b).status).toBe('proposed');
      expect(platformDecisions(b.org)).toEqual([]);
      expect(platformDecisions(a.org).every((decision) => decision.subjectId === a.proposal.id)).toBe(true);
    });

    it('runs no pass while another replica holds the lease, and frees it after its own pass', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-canary');
      expect(repos.evolutionLease.tryAcquire(AUTO_RELEASE_LEASE_KEY, 'other-replica', 60_000)).toBe(true);

      expect(await buildService().pass()).toEqual({ ran: false, steps: [] });
      expect(proposalOf(world).status).toBe('proposed');

      repos.evolutionLease.release(AUTO_RELEASE_LEASE_KEY, 'other-replica');
      expect((await buildService().pass()).ran).toBe(true);
      expect(proposalOf(world).status).toBe('approved');
      // The pass gave the lease back.
      expect(repos.evolutionLease.tryAcquire(AUTO_RELEASE_LEASE_KEY, 'other-replica', 60_000)).toBe(true);
    });

    it('lets only one of two concurrent passes act', async () => {
      const world = await seedWorld('a');
      setLevel(world.org, 'auto-canary');

      const reports = await Promise.all([buildService().pass(), buildService().pass()]);

      expect(reports.map((report) => report.ran).sort()).toEqual([false, true]);
      expect(platformDecisions(world.org)).toHaveLength(1);
    });
  });

  describe('monitor', () => {
    const config = (enabled: boolean) => ({ selfEvolve: { enabled } }) as Pick<AppConfig, 'selfEvolve'>;

    it('does nothing while self-evolve is off', async () => {
      const pass = vi.fn(async () => ({ ran: true, steps: [] }));
      const monitor = new AutoReleaseMonitor({ config: config(false), autoRelease: { pass }, logger: silent });

      monitor.start(60_000);
      await monitor.poll();
      await monitor.stop();

      expect(pass).not.toHaveBeenCalled();
    });

    it('runs a pass, never two at once, logs a failed one and stops cleanly', async () => {
      let finish: () => void = () => undefined;
      const pass = vi.fn(() => new Promise<{ ran: boolean; steps: [] }>((resolve) => { finish = () => resolve({ ran: true, steps: [] }); }));
      const error = vi.fn();
      const monitor = new AutoReleaseMonitor({ config: config(true), autoRelease: { pass }, logger: { error } });

      monitor.start(60_000);
      void monitor.poll();
      expect(pass).toHaveBeenCalledTimes(1);
      const stopped = monitor.stop();
      finish();
      await stopped;

      pass.mockRejectedValueOnce(new Error('boom'));
      await monitor.poll();
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'auto-release pass failed');
    });
  });
});
