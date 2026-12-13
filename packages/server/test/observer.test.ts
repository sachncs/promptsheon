import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { AppConfig, Manifest } from '@promptsheon/shared';
import type { z } from 'zod';
import type { EvolutionOptions, EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { Augmenter, MAX_CASES_PER_MODE } from '../src/agents/observer/augmenter.js';
import { FAILURES_PER_CALL, FailureMiner, type FailureExample, type FailureMode } from '../src/agents/observer/failure-miner.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { MINED_FAILURES_DATASET_NAME, OBSERVER_AUGMENTED_ACTION, OBSERVER_MINED_ACTION, ObserverService, type ObservationReport } from '../src/application/observer-service.js';
import { SelfEvolveService, type CycleEvolver } from '../src/application/self-evolve-service.js';
import { AuditChain } from '../src/audit/chain.js';
import type { StructuredTransport } from '../src/evaluation/judge.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { ObservedFailureRepo } from '../src/repos/observed-failures.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { SelfEvolveCycleRepo } from '../src/repos/self-evolve-cycle.js';
import { ObserverMonitor } from '../src/scheduler/observer-monitor.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest } from './helpers/manifest.js';

const ORG = 'org-a';
const OTHER = 'org-b';
const CAP = 'cap-a';
const OTHER_CAP = 'cap-b';
const T0 = Date.parse('2026-06-10T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const silentLogger = { info: () => undefined, error: () => undefined };
/** What each scripted model call reports as spent. */
const CALL_COST_USD = 0.01;

/** A scripted stand-in for Claude: answers each request from `reply`, validated against the request's schema like the real transport. */
function scripted(reply: (payload: Record<string, unknown>) => unknown, onSpent: (costUsd: number) => void = () => undefined): { transport: StructuredTransport; payloads: Array<Record<string, unknown>> } {
  const payloads: Array<Record<string, unknown>> = [];
  const transport: StructuredTransport = async <T,>(_system: string, payload: string, schema: z.ZodType<T>): Promise<T> => {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    payloads.push(parsed);
    onSpent(CALL_COST_USD);
    return schema.parse(reply(parsed));
  };
  return { transport, payloads };
}

function failure(id: string, input = `question ${id}`): FailureExample {
  return { id, input: JSON.stringify({ question: input }), output: 'wrong', expected: null, reason: 'the answer was wrong' };
}

const idsOf = (payload: Record<string, unknown>): string[] => (payload['failures'] as Array<{ id: string }>).map((item) => item.id);

describe('failure miner', () => {
  it('groups failures into named modes and rejects modes citing ids it was not shown', async () => {
    const { transport, payloads } = scripted((payload) => ({
      modes: [
        { name: 'Wrong units', hypothesis: 'It ignores\nthe unit asked for.', memberIds: idsOf(payload).slice(0, 2) },
        { name: 'Invented', hypothesis: 'Cites an unknown failure.', memberIds: [idsOf(payload)[2], 'made-up-id'] },
        { name: 'Empty', hypothesis: 'No members.', memberIds: [] },
      ],
    }));
    const { modes, rejected } = await new FailureMiner(transport).mine([failure('f3'), failure('f1'), failure('f2')]);

    expect(modes).toEqual([{ name: 'Wrong units', hypothesis: 'It ignores the unit asked for.', memberIds: ['f1', 'f2'] }]);
    expect(rejected).toBe(2);
    // A goldfish: the call carries the failures and nothing else.
    expect(Object.keys(payloads[0]!)).toEqual(['failures']);
  });

  it('batches deterministically by id and merges a mode named alike in two batches', async () => {
    const failures = Array.from({ length: FAILURES_PER_CALL + 5 }, (_, index) => failure(`f${String(index).padStart(2, '0')}`)).reverse();
    const { transport, payloads } = scripted((payload) => ({ modes: [{ name: 'Too terse', hypothesis: 'It stops early.', memberIds: idsOf(payload) }] }));
    const { modes } = await new FailureMiner(transport).mine(failures);

    expect(payloads.map(idsOf)).toEqual([
      Array.from({ length: FAILURES_PER_CALL }, (_, index) => `f${String(index).padStart(2, '0')}`),
      Array.from({ length: 5 }, (_, index) => `f${FAILURES_PER_CALL + index}`),
    ]);
    expect(modes).toHaveLength(1);
    expect(modes[0]?.memberIds).toHaveLength(FAILURES_PER_CALL + 5);
  });
});

describe('augmenter', () => {
  const mode: FailureMode = { name: 'Wrong units', hypothesis: 'It ignores the unit asked for.', memberIds: ['f1'] };
  const sealedInput = JSON.stringify({ question: 'Convert 5 miles to kilometres and answer in metres' });

  it('drops cases that copy a sealed input, an example or each other, and keeps new ones', async () => {
    const { transport, payloads } = scripted(() => ({
      cases: [
        { inputs: { question: 'Convert 5 miles to kilometres and answer in metres' }, expected: 'Answers in metres.' },
        { inputs: { question: 'convert 5 MILES to kilometres, and answer in metres!' }, expected: 'Answers in metres.' },
        { inputs: { question: 'question f1' }, expected: 'Copies the example.' },
        { inputs: { question: 'How heavy is 3 pounds in grams?' }, expected: 'Answers in grams.' },
        { inputs: { question: 'How heavy is 3 pounds in grams' }, expected: 'A duplicate of the case before.' },
        { inputs: { question: 'What is 2 litres in millilitres?' }, expected: '' },
        { inputs: {}, expected: 'No inputs.' },
      ],
    }));
    const result = await new Augmenter(transport).augment(mode, [failure('f1'), failure('f9')], 3, [sealedInput]);

    expect(result.cases).toEqual([{ inputs: { question: 'How heavy is 3 pounds in grams?' }, expected: 'Answers in grams.' }]);
    expect(result.dropped).toBe(6);
    // The forbidden inputs are checked here; the model never sees them, nor failures outside the mode.
    expect(JSON.stringify(payloads[0])).not.toContain('miles');
    expect(JSON.stringify(payloads[0])).not.toContain('question f9');
  });

  it('writes at most k cases, and never more than its own cap', async () => {
    const many = Array.from({ length: 10 }, (_, index) => ({ inputs: { question: `distinct topic number ${index} ${'abcdefghij'[index]}` }, expected: 'ok' }));
    const { transport, payloads } = scripted(() => ({ cases: many }));
    expect((await new Augmenter(transport).augment(mode, [], 2, [])).cases).toHaveLength(2);
    expect((await new Augmenter(transport).augment(mode, [], 50, [])).cases).toHaveLength(MAX_CASES_PER_MODE);
    expect(payloads[1]?.['casesWanted']).toBe(MAX_CASES_PER_MODE);
  });
});

describe('observer', () => {
  let db: Database.Database;
  let now: number;
  let store: DecisionStore;
  let governor: AutonomyGovernor;
  let datasets: DatasetRepo;
  let evolver: RecordingEvolver;
  let cycles: SelfEvolveService;
  let spentCalls: { miner: number; augmenter: number };
  let minerReply: (payload: Record<string, unknown>) => unknown;
  let augmenterReply: (payload: Record<string, unknown>) => unknown;
  let service: ObserverService;

  const config: Pick<AppConfig, 'selfEvolve'> = { selfEvolve: { enabled: true, defaultCooldownSec: 0, maxConcurrent: 2, cycleBudgetUsd: 0.5 } };

  beforeEach(() => {
    db = buildTestDb();
    now = T0;
    store = new DecisionStore(db, () => new Date(now));
    governor = new AutonomyGovernor({ store, audit: new AuditChain(db, false), now: () => new Date(now) });
    seedCapability(db, ORG, CAP);
    seedCapability(db, OTHER, OTHER_CAP);
    const capabilities = new CapabilityRepo(db);
    capabilities.updateInOrg(CAP, ORG, { selfEvolveEnabled: true, selfEvolveMinScore: 0.8, selfEvolveMaxRevisions: 5, selfEvolveCooldownSec: 0, selfEvolveTargetEnv: 'prod' });
    const releases = new ReleaseRepo(db);
    const release = releases.create({ capabilityId: CAP, capabilityVersion: 1, capabilityVersionId: null, manifest: JSON.stringify(buildLeafManifest()), environment: 'prod' });
    releases.updateStatusInOrg(release.id, ORG, 'active');
    datasets = new DatasetRepo(db);
    evolver = new RecordingEvolver();
    cycles = new SelfEvolveService({
      config, capabilities, releases, datasets, cycles: new SelfEvolveCycleRepo(db, () => now), evolver, logger: silentLogger, governor, now: () => now,
    });
    spentCalls = { miner: 0, augmenter: 0 };
    minerReply = (payload) => ({ modes: [{ name: 'Wrong units', hypothesis: 'It ignores the unit asked for.', memberIds: idsOf(payload) }] });
    augmenterReply = () => ({
      cases: [
        { inputs: { question: 'How many grams are in 3 pounds?' }, expected: 'Answers in grams.' },
        { inputs: { question: 'What is 2 litres in millilitres?' }, expected: 'Answers in millilitres.' },
      ],
    });
    service = new ObserverService({
      capabilities,
      failures: new ObservedFailureRepo(db),
      datasets,
      decisions: store,
      governor,
      agentsFor: (_organizationId, onSpent) => ({
        miner: new FailureMiner(scripted((payload) => { spentCalls.miner += 1; return minerReply(payload); }, onSpent).transport),
        augmenter: new Augmenter(scripted((payload) => { spentCalls.augmenter += 1; return augmenterReply(payload); }, onSpent).transport),
      }),
      evolution: cycles,
      logger: silentLogger,
      now: () => now,
    });
    for (const id of ['x1', 'x2', 'x3']) seedFailedExecution(db, CAP, id, new Date(T0 - HOUR).toISOString());
  });

  afterEach(async () => {
    await cycles.stop();
    db.close();
  });

  const allowEvolving = () => governor.configure(ORG, 'u-admin', { level: 'propose', maxActionsPerDay: 20, maxSpendUsdPerDay: 5 });
  const platformDecisions = () => store.list(ORG, { limit: 50 }).filter((decision) => decision.actorKind === 'platform');
  const casesOf = (organizationId: string, capabilityId: string) => datasets.findByCapabilityIdInOrg(capabilityId, organizationId)
    .flatMap((dataset) => (datasets.findCasesInOrg(dataset.id, organizationId) ?? []).map((testCase) => ({ dataset: dataset.name, ...testCase })));

  it('spends and writes nothing when autonomy refuses to observe', async () => {
    governor.setHalted(ORG, 'u-admin', true, 'investigating');
    const report = await service.observe(ORG, CAP);

    expect(report).toEqual({ status: 'refused', reason: 'autonomy is halted: investigating' });
    expect(spentCalls).toEqual({ miner: 0, augmenter: 0 });
    expect(platformDecisions()).toEqual([]);
    expect(casesOf(ORG, CAP)).toEqual([]);
    expect(evolver.calls).toEqual([]);
  });

  it('at the observe level mines and records the modes, but writes no case and starts no cycle', async () => {
    const report = await service.observe(ORG, CAP);

    expect(report).toMatchObject({ status: 'observed', failures: 3, caseIds: [], cycle: null, evolveRefusal: "the organization's autonomy level is observe; this needs propose" });
    expect(spentCalls).toEqual({ miner: 1, augmenter: 0 });
    const [mined] = platformDecisions();
    expect(mined).toMatchObject({ actorId: 'observer', action: OBSERVER_MINED_ACTION, subjectKind: 'capability', subjectId: CAP, autonomyLevel: 'observe', costUsd: CALL_COST_USD });
    expect(mined?.evidence).toMatchObject({
      failureIds: ['execution:x1', 'execution:x2', 'execution:x3'],
      outcome: { modes: [{ name: 'Wrong units', memberIds: ['execution:x1', 'execution:x2', 'execution:x3'] }], rejectedModes: 0 },
    });
    expect(casesOf(ORG, CAP)).toEqual([]);
    expect(evolver.calls).toEqual([]);
  });

  it('when evolving is allowed, adds cases to the capability\'s own mined dataset and starts an observer cycle over it', async () => {
    const othersDataset = datasets.createInOrg({ capabilityId: OTHER_CAP, name: MINED_FAILURES_DATASET_NAME }, OTHER)!;
    allowEvolving();
    const report = await service.observe(ORG, CAP);
    await cycles.idle();

    expect(report.status).toBe('observed');
    const cases = casesOf(ORG, CAP);
    expect(cases.map((testCase) => [testCase.dataset, JSON.parse(testCase.inputs), JSON.parse(testCase.expected)])).toEqual([
      [MINED_FAILURES_DATASET_NAME, { question: 'How many grams are in 3 pounds?' }, 'Answers in grams.'],
      [MINED_FAILURES_DATASET_NAME, { question: 'What is 2 litres in millilitres?' }, 'Answers in millilitres.'],
    ]);
    expect(report).toMatchObject({ caseIds: cases.map((testCase) => testCase.id) });
    expect(datasets.findCasesInOrg(othersDataset.id, OTHER)).toEqual([]);
    expect(store.list(OTHER, { limit: 10 })).toEqual([]);

    const minedDataset = datasets.findByCapabilityIdInOrg(CAP, ORG).find((dataset) => dataset.name === MINED_FAILURES_DATASET_NAME)!;
    expect(evolver.calls).toHaveLength(1);
    expect(evolver.calls[0]).toMatchObject({ organizationId: ORG, datasetIds: [minedDataset.id] });
    expect(cycles.history(CAP, ORG, 5)?.map((cycle) => cycle.trigger)).toEqual(['observer']);

    const decisions = platformDecisions();
    expect(decisions.map((decision) => decision.action).sort()).toEqual([OBSERVER_AUGMENTED_ACTION, OBSERVER_MINED_ACTION, 'self-evolve.started'].sort());
    expect(decisions.find((decision) => decision.action === 'self-evolve.started')?.reason).toMatch(/observer mined failure modes/);
    // Every decision was completed with an outcome.
    expect(decisions.every((decision) => 'outcome' in decision.evidence)).toBe(true);
    expect(decisions.find((decision) => decision.action === OBSERVER_AUGMENTED_ACTION)).toMatchObject({ costUsd: CALL_COST_USD, evidence: { outcome: { datasetId: minedDataset.id, dropped: 0 } } });
  });

  it('never writes a case that copies a sealed case of the capability', async () => {
    const sealed = datasets.createInOrg({ capabilityId: CAP, name: 'held-out', sealed: true }, ORG)!;
    datasets.addCase(sealed.id, { inputs: JSON.stringify({ question: 'How many grams are in 3 pounds?' }), expected: JSON.stringify('secret') });
    allowEvolving();
    const report = await service.observe(ORG, CAP);

    const mined = casesOf(ORG, CAP).filter((testCase) => testCase.dataset === MINED_FAILURES_DATASET_NAME);
    expect(mined.map((testCase) => JSON.parse(testCase.inputs))).toEqual([{ question: 'What is 2 litres in millilitres?' }]);
    expect(report).toMatchObject({ status: 'observed', caseIds: [mined[0]!.id] });
  });

  it('mines no failure from a sealed evaluation, nor any of another organization\'s capability', async () => {
    seedFailedExecution(db, OTHER_CAP, 'y1', new Date(T0 - HOUR).toISOString());
    const sealed = datasets.createInOrg({ capabilityId: CAP, name: 'held-out', sealed: true }, ORG)!;
    const open = datasets.createInOrg({ capabilityId: CAP, name: 'golden' }, ORG)!;
    seedFailedEvaluationCase(db, CAP, sealed.id, 'sealed-result', 'the sealed question');
    seedFailedEvaluationCase(db, CAP, open.id, 'open-result', 'the open question');
    seedLowJudgeScore(db, ORG, 'x1', 'score-1', 0.2);
    seedLowJudgeScore(db, ORG, 'x2', 'score-2', 0.9);

    const failures = new ObservedFailureRepo(db).recentForCapability(ORG, CAP, { since: new Date(T0 - 24 * HOUR).toISOString(), limit: 40 });
    expect(failures.map((item) => item.id).sort()).toEqual(['evaluation:open-result', 'execution:x1', 'execution:x2', 'execution:x3', 'judge:score-1']);
    expect(failures.find((item) => item.id === 'evaluation:open-result')).toMatchObject({ input: JSON.stringify({ question: 'the open question' }), expected: JSON.stringify('good'), reason: 'judge: off topic' });
    expect(new ObservedFailureRepo(db).recentForCapability(OTHER, CAP, { since: '2000-01-01', limit: 40 })).toEqual([]);
    expect(await service.observe(OTHER, CAP)).toEqual({ status: 'not_found' });
  });

  it('records a failed mining pass as failed, which starts the governor\'s backoff', async () => {
    minerReply = () => { throw new Error('model unavailable'); };
    allowEvolving();
    const report = await service.observe(ORG, CAP);

    expect(report).toMatchObject({ status: 'failed', stage: 'mine', error: 'model unavailable' });
    expect(platformDecisions()[0]?.evidence).toMatchObject({ outcome: { error: 'model unavailable' } });
    expect(governor.settings(ORG)).toMatchObject({ consecutiveFailures: 1 });
    expect(governor.permit(ORG, 'observe')).toMatchObject({ ok: false, refusal: { kind: 'backoff' } });
    expect(casesOf(ORG, CAP)).toEqual([]);
    expect(evolver.calls).toEqual([]);
  });

  it('starts no cycle when writing cases fails', async () => {
    augmenterReply = () => { throw new Error('reply cut off'); };
    allowEvolving();
    expect(await service.observe(ORG, CAP)).toMatchObject({ status: 'failed', stage: 'augment', error: 'reply cut off' });
    expect(evolver.calls).toEqual([]);
    expect(governor.settings(ORG).consecutiveFailures).toBe(1);
  });

  it('spends nothing on too few failures, and observes a capability at most once per interval', async () => {
    db.prepare("DELETE FROM executions WHERE id = 'x3'").run();
    expect(await service.observe(ORG, CAP)).toEqual({ status: 'quiet', failures: 2 });
    expect(spentCalls.miner).toBe(0);
    expect(platformDecisions()).toEqual([]);

    seedFailedExecution(db, CAP, 'x3', new Date(T0 - HOUR).toISOString());
    expect((await service.observe(ORG, CAP)).status).toBe('observed');
    now += HOUR;
    expect(await service.observe(ORG, CAP)).toMatchObject({ status: 'too_soon' });
    expect(spentCalls.miner).toBe(1);

    // Past the interval, only failures since the last observation count.
    now += 6 * HOUR;
    expect(await service.observe(ORG, CAP)).toEqual({ status: 'quiet', failures: 0 });
  });

  it('runs periodically over every opted-in capability, and a failing one never blocks the rest', async () => {
    const observed: string[] = [];
    const monitor = new ObserverMonitor({
      config,
      capabilities: { listSelfEvolveEnabled: () => [{ capability: { id: 'c1' } as never, organizationId: ORG }, { capability: { id: 'c2' } as never, organizationId: OTHER }] },
      observer: {
        observe: async (organizationId: string, capabilityId: string): Promise<ObservationReport> => {
          observed.push(`${organizationId}/${capabilityId}`);
          if (capabilityId === 'c1') throw new Error('boom');
          return { status: 'quiet', failures: 0 };
        },
      },
      logger: silentLogger,
    });
    await monitor.poll();
    expect(observed).toEqual([`${ORG}/c1`, `${OTHER}/c2`]);

    const disabled = new ObserverMonitor({ config: { selfEvolve: { ...config.selfEvolve, enabled: false } }, capabilities: { listSelfEvolveEnabled: () => { throw new Error('must not be read'); } }, observer: { observe: async () => ({ status: 'not_found' }) }, logger: silentLogger });
    await disabled.poll();
    await monitor.stop();
  });
});

/** Evolver stand-in recording the options of every cycle. */
class RecordingEvolver implements CycleEvolver {
  calls: EvolutionOptions[] = [];

  async evolve(_hash: string, _manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult> {
    this.calls.push(options);
    return {
      passed: false, manifestHash: 'h0', bestScore: 0.5, bestManifestHash: 'h0', iterations: 1, totalCost: 0.02,
      history: [{ iteration: 1, manifestHash: 'h0', score: 0.5, cost: 0.02, revised: false, timestamp: '2026-06-01T00:00:00Z' }],
      pendingApproval: false, proposals: [],
    };
  }
}

function seedCapability(db: Database.Database, organizationId: string, capabilityId: string): void {
  db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, '2026-01-01', '2026-01-01')`).run(`ws-${organizationId}`, organizationId);
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', '2026-01-01', '2026-01-01')`).run(`proj-${organizationId}`, `ws-${organizationId}`);
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', '2026-01-01', '2026-01-01')`).run(capabilityId, `proj-${organizationId}`);
  db.prepare(`INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_at) VALUES (?, ?, 1, '{}', 'h', '2026-01-01')`).run(`v-${capabilityId}`, capabilityId);
}

function seedFailedExecution(db: Database.Database, capabilityId: string, id: string, at: string): void {
  db.prepare(`INSERT INTO executions (id, capability_version_id, timestamp, inputs, outputs, error) VALUES (?, ?, ?, ?, 'partial answer', 'tool timed out')`)
    .run(id, `v-${capabilityId}`, at, JSON.stringify({ question: `failing question ${id}` }));
}

function seedFailedEvaluationCase(db: Database.Database, capabilityId: string, datasetId: string, resultId: string, question: string): void {
  const caseId = `case-${resultId}`;
  const releaseId = `rel-${resultId}`;
  db.prepare(`INSERT INTO dataset_cases (id, dataset_id, seq, inputs, expected) VALUES (?, ?, 1, ?, ?)`).run(caseId, datasetId, JSON.stringify({ question }), JSON.stringify('good'));
  db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at) VALUES (?, ?, 1, '{}', 'dev', 'draft', '2026-01-01')`).run(releaseId, capabilityId);
  db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, started_at) VALUES (?, ?, ?, 'correctness', ?)`).run(`run-${resultId}`, releaseId, datasetId, new Date(T0 - HOUR).toISOString());
  db.prepare(`INSERT INTO eval_results (id, run_id, case_id, seq, passed, actual, error) VALUES (?, ?, ?, 1, 0, 'bad answer', 'judge: off topic')`).run(resultId, `run-${resultId}`, caseId);
}

function seedLowJudgeScore(db: Database.Database, organizationId: string, executionId: string, scoreId: string, value: number): void {
  db.prepare(`INSERT INTO trace_runs (id, organization_id, execution_id, name, start_time) VALUES (?, ?, ?, 'run', ?)`).run(`trace-${scoreId}`, organizationId, executionId, new Date(T0 - HOUR).toISOString());
  db.prepare(`INSERT INTO trace_scores (id, trace_run_id, evaluator, name, value, rationale, created_at) VALUES (?, ?, 'judge', 'judge_score', ?, 'misses the unit', ?)`)
    .run(scoreId, `trace-${scoreId}`, value, new Date(T0 - HOUR).toISOString());
}
