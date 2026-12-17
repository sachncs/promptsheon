import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { casesFromIntent, hashIntentSpec, IntentSpecSchema, settingsFromIntent, type IntentPlan, type IntentSpec } from '@promptsheon/shared';
import { CapabilitySettingsService, capabilitySettingSecretName, SettingsMissingError, UnknownSettingError } from '../src/application/capability-settings.js';
import { ExecutionService } from '../src/application/execution-service.js';
import { IntentBuildService, type IntentBuildView } from '../src/application/intent-build-service.js';
import { IntentOutcomeService } from '../src/application/intent-outcome-service.js';
import { IntentService } from '../src/application/intent-service.js';
import { SETTINGS_HEADING } from '../src/agents/executor/prompt.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CapabilityVersionSettingsRepo } from '../src/repos/capability-version-settings.js';
import { CapabilityRepo } from '../src/repos/capability.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { IntentRepo } from '../src/repos/intent.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { ProjectRepo } from '../src/repos/project.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { VersionRepo } from '../src/repos/version.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerIntentRoutes } from '../src/routes/intent.js';
import { startClaude } from './helpers/claude.js';
import { buildTestDb } from './helpers/db.js';
import { buildExecutorHarness, claudeDeps, claudeNode } from './helpers/executor-harness.js';
import { buildManifest } from './helpers/manifest.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

const AT = '2026-12-17T00:00:00.000Z';
const CUTOFF = '2026-12-01T00:00:00Z';
const TOKEN = 'feed-token-value-0001';

/** The Review tagger's permissions: its go-live cutoff is a setting, and a feed token is a secret one. */
const spec: IntentSpec = IntentSpecSchema.parse({
  goal: 'Tag reviews posted after go-live.',
  criteria: [{ id: 'tag', given: 'a review', when: 'it is tagged', then: 'it gets one tag' }],
  permissions: [
    { resource: 'reviews feed', access: 'read', reason: 'to read new reviews' },
    { resource: 'Go-live cutoff configuration setting', access: 'read', reason: 'to skip reviews posted before go-live' },
    { resource: 'Feed API token setting', access: 'read', reason: 'to authenticate to the feed' },
  ],
  examples: ['a', 'b', 'c'].map((id) => ({ id, kind: 'typical', input: `review ${id}`, expectedOutput: `tag ${id}`, status: 'accepted' })),
  budget: { maxCostUsdPerRun: 0.01 },
});

const planOf = (intentId: string, intentSpec: IntentSpec): IntentPlan => {
  const settings = settingsFromIntent(intentSpec);
  return {
    intentId,
    intentSeq: 1,
    intentHash: hashIntentSpec(intentSpec),
    nodes: [{ id: 'tagger', name: 'Tagger', description: 'Tags a review', goal: 'Tag each review', suggestedPrompt: 'You tag one app review.' }],
    edges: [],
    splitReasons: {},
    ...casesFromIntent(intentSpec),
    grantRequests: intentSpec.permissions,
    ...(settings.length > 0 ? { settings } : {}),
  };
};

describe('intent settings', () => {
  let db: Database.Database;
  let tenant: SeededTenant;
  let other: SeededTenant;
  let intents: IntentRepo;
  let vault: VaultRepo;
  let settings: CapabilitySettingsService;
  let builds: IntentBuildService;
  let projectId: string;

  /** A confirmed intent of `tenant` whose version 1 is planned from `intentSpec`. */
  const plannedIntent = (intentSpec: IntentSpec = spec): string => {
    const id = randomUUID();
    intents.create({ id, orgId: tenant.orgId, workspaceId: tenant.workspaceId, request: 'tag reviews', createdBy: tenant.userId, createdAt: AT },
      { hash: hashIntentSpec(intentSpec), spec: intentSpec, restatement: 'r', questions: [], cause: 'elicited', createdBy: tenant.userId, createdAt: AT });
    intents.confirm(id, tenant.orgId, 1, AT);
    intents.savePlan(tenant.orgId, planOf(id, intentSpec), tenant.userId, AT);
    return id;
  };
  const storedRows = () => db.prepare('SELECT key, secret, value FROM capability_version_settings ORDER BY position').all();

  beforeEach(() => {
    db = buildTestDb();
    tenant = seedTenant(db, 'a');
    other = seedTenant(db, 'b');
    intents = new IntentRepo(db);
    vault = new VaultRepo(db, new LocalKms(db));
    settings = new CapabilitySettingsService({ settings: new CapabilityVersionSettingsRepo(db), vault });
    const projects = new ProjectRepo(db);
    const project = projects.createInOrg({ workspaceId: tenant.workspaceId, name: 'Reviews' }, tenant.orgId);
    if (!project) throw new Error('project not created');
    projectId = project.id;
    builds = new IntentBuildService({
      intents, projects, capabilities: new CapabilityRepo(db), versions: new VersionRepo(db), manifests: new ManifestRepo(db), datasets: new DatasetRepo(db),
      settings, atomically: (work) => db.transaction(work)(),
    });
  });

  afterEach(() => db.close());

  describe('building', () => {
    it('stores the values on the version, keeps a secret only in the vault, and shows it as set without its value', () => {
      const id = plannedIntent();
      const build = builds.build(tenant.orgId, id, tenant.userId, {
        seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': CUTOFF, 'feed-api-token': TOKEN },
      });

      expect(build.settings).toEqual([
        { key: 'go-live-cutoff', name: 'Go-live cutoff', description: 'to skip reviews posted before go-live', secret: false, set: true, value: CUTOFF },
        { key: 'feed-api-token', name: 'Feed API token', description: 'to authenticate to the feed', secret: true, set: true, value: null },
      ]);
      expect(storedRows()).toEqual([{ key: 'go-live-cutoff', secret: 0, value: CUTOFF }, { key: 'feed-api-token', secret: 1, value: null }]);
      expect(vault.resolve(tenant.orgId, capabilitySettingSecretName(build.capabilityVersionId, 'feed-api-token'))).toBe(TOKEN);
      expect(JSON.stringify(builds.builds(tenant.orgId, id))).not.toContain(TOKEN);
      // Another organization sees none of them.
      expect(settings.view(other.orgId, build.capabilityVersionId)).toEqual([]);
    });

    it('records a setting left out as not set, and refuses a value for a setting the plan does not declare, building nothing', () => {
      const id = plannedIntent();
      const build = builds.build(tenant.orgId, id, tenant.userId, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': CUTOFF } });
      expect(build.settings.map(({ key, set }) => ({ key, set }))).toEqual([{ key: 'go-live-cutoff', set: true }, { key: 'feed-api-token', set: false }]);

      const versions = () => (db.prepare('SELECT COUNT(*) AS n FROM capability_versions').get() as { n: number }).n;
      const before = versions();
      expect(() => builds.build(tenant.orgId, id, tenant.userId, { seq: 1, projectId, capabilityId: build.capabilityId, settings: { region: 'eu' } }))
        .toThrow(UnknownSettingError);
      expect(versions()).toBe(before);
    });

    it('builds a plan that declares no settings exactly as before, with none on the version', () => {
      const plain = IntentSpecSchema.parse({ ...spec, permissions: [spec.permissions[0]] });
      const id = plannedIntent(plain);
      expect(intents.latestPlanInOrg(id, tenant.orgId)?.plan).not.toHaveProperty('settings');
      const build = builds.build(tenant.orgId, id, tenant.userId, { seq: 1, projectId, capabilityName: 'Review tagger' });
      expect(build.settings).toEqual([]);
      expect(storedRows()).toEqual([]);
    });
  });

  describe('routes', () => {
    let app: FastifyInstance;
    let caller: OrgContext | undefined;
    const submitted = vi.fn();
    const deliver = vi.fn();

    beforeEach(async () => {
      const refuse = () => { throw new Error('no model call is expected'); };
      const intentService = new IntentService({ repo: intents, elicitor: { elicit: refuse, refine: refuse }, planner: { plan: refuse }, workspaceInOrg: () => true });
      submitted.mockReset().mockImplementation(() => { throw new Error('queued'); });
      deliver.mockReset();
      const outcomes = new IntentOutcomeService({
        intents: intentService,
        builds,
        steward: { deliver },
        decisions: { recordPerson: vi.fn() },
        jobs: { submitIntentOutcome: submitted, findJob: vi.fn(), findLatestByExclusiveKey: vi.fn(), cancelJob: vi.fn(), waitForEnd: vi.fn() },
        progress: { publish: vi.fn(), read: () => [] },
      });
      app = Fastify({ logger: false });
      registerErrorHandler(app);
      app.addHook('preHandler', async (request) => {
        if (caller) request.orgContext = caller;
      });
      registerIntentRoutes(app, intentService, builds, outcomes);
      await app.ready();
      caller = testOrgContext(tenant.orgId, 'editor', tenant.userId);
    });

    afterEach(async () => {
      caller = undefined;
      await app.close();
    });

    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });

    it('takes the settings with the build and lists them on the intent\'s builds', async () => {
      const id = plannedIntent();
      const created = await post(`/api/intents/${id}/builds`, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': ` ${CUTOFF} `, 'feed-api-token': TOKEN } });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.body).not.toContain(TOKEN);
      const listed = (await app.inject({ method: 'GET', url: `/api/intents/${id}/builds` })).json<{ items: IntentBuildView[] }>();
      expect(listed.items[0]?.settings.map(({ key, set, value }) => ({ key, set, value }))).toEqual([
        { key: 'go-live-cutoff', set: true, value: CUTOFF },
        { key: 'feed-api-token', set: true, value: null },
      ]);
    });

    it('refuses an empty value and an unknown setting with the standard error shape', async () => {
      const id = plannedIntent();
      const empty = await post(`/api/intents/${id}/builds`, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': '  ' } });
      expect(empty.statusCode).toBe(422);
      expect(empty.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
      const unknown = await post(`/api/intents/${id}/builds`, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { region: 'eu' } });
      expect(unknown.statusCode).toBe(422);
      expect(unknown.json()).toEqual({ error: { code: 'UNKNOWN_SETTING', message: 'the plan declares no setting "region"', keys: ['region'] } });
    });

    it('refuses a task before it is queued or any model is called, naming each setting the build lacks', async () => {
      const id = plannedIntent();
      expect((await post(`/api/intents/${id}/builds`, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': CUTOFF } })).statusCode).toBe(201);

      const refused = await post(`/api/intents/${id}/outcomes`, { inputs: { review: 'Love it' } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({
        error: {
          code: 'SETTINGS_MISSING',
          message: 'this agent was built without a value for the setting "Feed API token", so it cannot run; build a new version that sets it',
          settings: [{ key: 'feed-api-token', name: 'Feed API token' }],
        },
      });
      expect(submitted).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    });

    it('queues a task once the current build has every setting', async () => {
      const id = plannedIntent();
      await post(`/api/intents/${id}/builds`, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': CUTOFF, 'feed-api-token': TOKEN } });
      await post(`/api/intents/${id}/outcomes`, { inputs: { review: 'Love it' } }).catch(() => undefined);
      expect(submitted).toHaveBeenCalledTimes(1);
    });
  });

  describe('runs', () => {
    let replay: ClaudeReplay;
    let harness: ManifestRunQueueHarness<ExecutionService>;
    let versionId: string;
    const manifest = buildManifest([claudeNode('tagger', 'You tag one app review.')]);
    const traces = { startRun: vi.fn(() => ({ id: 'trace-1' })), finalize: vi.fn() };
    const jobCount = () => (db.prepare('SELECT COUNT(*) AS n FROM execution_jobs').get() as { n: number }).n;
    const run = () => harness.service.run('hash-1', tenant.orgId, { executionId: randomUUID(), inputs: { review: 'Love it' }, environment: 'prod', preview: true, actorId: tenant.userId });

    beforeEach(async () => {
      // No exchange is recorded for this suite: the endpoint refuses every call, and keeps what it was sent.
      replay = await startClaude('intent-settings');
      const id = plannedIntent();
      versionId = builds.build(tenant.orgId, id, tenant.userId, { seq: 1, projectId, capabilityName: 'Review tagger', settings: { 'go-live-cutoff': CUTOFF } }).capabilityVersionId;
      const { executor } = buildExecutorHarness(claudeDeps(replay));
      traces.startRun.mockClear();
      harness = startManifestRunQueue(db, (queue) => new ExecutionService(
        { findByHashInOrg: () => manifest, findCapabilityVersionIdInOrg: () => versionId },
        { findActiveByManifestHashInOrg: () => [] },
        traces,
        { create: vi.fn() },
        executor,
        () => null,
        queue,
        undefined, undefined, undefined, undefined, undefined,
        (organizationId, capabilityVersionId) => settings.resolve(organizationId, capabilityVersionId),
      ));
    });

    afterEach(async () => {
      await harness.stop();
      await replay.close();
    });

    it('refuses a run of a version missing a setting before anything is queued, traced or sent to the model', async () => {
      await expect(run()).rejects.toThrow(SettingsMissingError);
      await expect(run()).rejects.toThrow('"Feed API token"');
      expect(jobCount()).toBe(0);
      expect(traces.startRun).not.toHaveBeenCalled();
      expect(replay.requests).toEqual([]);
    });

    it('stops an attempt already queued whose secret is gone from the vault, before any model call', async () => {
      vault.set(tenant.orgId, capabilitySettingSecretName(versionId, 'feed-api-token'), TOKEN, tenant.userId);
      vault.delete(tenant.orgId, capabilitySettingSecretName(versionId, 'feed-api-token'));
      const job = harness.durable.submitManifestRun({
        organizationId: tenant.orgId, executionId: randomUUID(), actorId: tenant.userId,
        manifestRun: { manifestHash: 'hash-1', environment: 'prod', releaseId: null, preview: true, traceId: null, capabilityVersionId: versionId },
        inputs: {},
      });
      const ended = await harness.durable.waitForEnd(tenant.orgId, job.id);
      expect(ended.state).toBe('failed');
      expect(ended.error).toMatch(/^SETTINGS_MISSING: .*"Feed API token"/);
      expect(traces.startRun).not.toHaveBeenCalled();
      expect(replay.requests).toEqual([]);
    });

    it('sends every setting, by name, to the model in the request of each run', async () => {
      vault.set(tenant.orgId, capabilitySettingSecretName(versionId, 'feed-api-token'), TOKEN, tenant.userId);

      // Nothing is recorded for this request, so the run fails; what matters is what the model was sent.
      await run().catch(() => undefined);

      expect(replay.requests.length).toBeGreaterThan(0);
      const sent = JSON.stringify(replay.requests[0]?.body.messages);
      expect(sent).toContain(JSON.stringify(`# User input\n{"review":"Love it"}\n\n${SETTINGS_HEADING}\n## Go-live cutoff\n${CUTOFF}\n\n## Feed API token\n${TOKEN}`).slice(1, -1));
    });
  });
});
