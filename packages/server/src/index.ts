import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { driftReviewOf, IntentDriftReviewer } from './agents/intent/drift-reviewer.js';
import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { loadConfig, previousVaultMasterKeysFromEnv, vaultMasterKeyFromEnv } from './config/env.js';
import { platformOperatorWarning, validateConfig, validateProviderEnvironment } from './config/validate.js';
import { createConnection, migrationOptionsFromConfig, runMigrations } from './db/index.js';
import { buildRepos, type Repos } from './repos/factory.js';
import { registerRoutes } from './routes/index.js';
import { registerErrorHandler, sendFrameworkError } from './routes/error-handler.js';
import { rowChangeCounter } from './db/busy.js';
import { authMiddleware } from './middleware/index.js';
import { orgContextMiddleware } from './middleware/org-context.js';
import { accessMatrixGate, requireClassifiedRoute } from './middleware/access-gate.js';
import { setApiSecurityHeaders } from './middleware/security-headers.js';
import { adminOnly, platformOperatorCheck } from './middleware/admin.js';
import { buildVaultRouteDeps } from './routes/vault.js';
import { DEFAULT_SSE_MAX_CONNECTIONS, DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL, SseHub } from './sse/hub.js';
import { handleShutdownSignals, type ShutdownSignal } from './infrastructure/shutdown-signals.js';
import { SettingsResolver } from './settings/resolver.js';
import { AuditChain } from './audit/chain.js';
import { loadExportSigner } from './audit/export-signer.js';
import { Scheduler } from './scheduler/scheduler.js';
import { EvaluationAgent } from './agents/evaluation/evaluation.js';
import { GoalBasedEvolutionAgent } from './agents/evolution/goal-evolver.js';
import { MutationPromotionService, readCasManifest } from './application/mutation-promotion-service.js';
import { MutationEvaluationService } from './application/mutation-evaluation-service.js';
import { CanaryRollbackService } from './application/canary-rollback-service.js';
import { CanaryLiveScoring } from './application/canary-live-scoring.js';
import { CanaryRollbackMonitor } from './scheduler/canary-rollback-monitor.js';
import { AlertRuleMonitor } from './scheduler/alert-rule-monitor.js';
import { AlertEvaluator } from './application/alert-evaluator.js';
import { AlertSignalRepo } from './repos/alert-signal.js';
import { InstallMetricsRepo } from './repos/install-metrics.js';
import { EvalRunCapacityRepo } from './repos/eval-run-capacity.js';
import { SelfEvolveMonitor } from './scheduler/self-evolve-monitor.js';
import { buildSelfEvolveScheduleHandler } from './scheduler/self-evolve-schedule.js';
import { buildEvalScheduleHandler, buildRedTeamScheduleHandler, buildReleaseRotationScheduleHandler } from './scheduler/release-schedules.js';
import { RED_TEAM_HEARTBEAT_MS, RED_TEAM_STALE_AFTER_MS, RedTeamService } from './application/red-team-service.js';
import { AutonomyGovernor } from './application/autonomy-governor.js';
import { RedTeamHarness } from './redteam/harness.js';
import { ATTACKER_MAX_TOKENS, AttackerAgent, RED_TEAM_ATTACKER_CAPABILITY } from './agents/redteam/attacker.js';
import { ReleaseEvaluationRunner } from './application/release-evaluation-runner.js';
import { releaseCandidateRedTeam } from './application/release-red-team.js';
import { BackgroundEvalRuns, EVAL_RUN_HEARTBEAT_MS, reconcileInterruptedEvalRuns } from './application/background-eval-runs.js';
import { CanaryRotationService } from './application/canary-rotation-service.js';
import { SELF_EVOLVE_HEARTBEAT_MS, SELF_EVOLVE_STALE_AFTER_MS, SelfEvolveService } from './application/self-evolve-service.js';
import { ReasoningCompiler } from './agents/compiler/compiler.js';
import { IdeaPlannerAgent } from './agents/planner/index.js';
import { ManifestGraphExecutor } from './agents/executor/index.js';
import { ExecutionService } from './application/execution-service.js';
import { GoalEvolutionJobs } from './application/goal-evolution-jobs.js';
import { selectByCanary } from './application/canary-routing.js';
import { serverSecretMarkers } from './security/secret-markers.js';
import { AgentMemoryService } from './application/agent-memory-service.js';
import { AutoEval } from './observability/auto-eval.js';
import { SpendGate } from './hardening/cost-caps.js';
import { SpendAdmissionScopes } from './hardening/spend-admissions.js';
import { EVAL_JUDGE_CAPABILITY } from './routes/eval.js';
import { CostForecastService } from './analysis/forecast.js';
import { CasStore, type AppConfig, type Release } from '@promptsheon/shared';
import { setupObservability } from './observability/setup.js';
import { importLegacySessionFiles } from './sessions/legacy-import.js';
import { SnapshotStore } from './snapshots/store.js';
import { liveAgentLookup } from './routes/snapshots.js';
import { CedarAuthorizer, installDefaultAuthorizer } from './policy/gate.js';
import { CedarToolPolicy } from './policy/tool-authorizer.js';
import { ClaudeRubricGrader, meteredRubricTransports } from './evaluation/rubric-judge.js';
import { meteredClaudeModels, strandsJudgeTransport, strandsStructuredTransport } from './evaluation/judge.js';
import { KNOWLEDGE_RETRIEVAL_CAPABILITY, RETRIEVAL_MAX_TOKENS } from './agents/knowledge/contextualizer.js';
import { KnowledgeRetrievalService } from './application/knowledge-retrieval-service.js';
import { PermissionSimulator } from './application/permission-simulator.js';
import { IncomingWebhookService } from './application/incoming-webhook-service.js';
import {
  buildChaosConfig,
  buildCostCap,
  buildLlmRouter,
  buildRateLimitOptions,
  buildReleaseService,
  createPrincipalRateLimitHook,
} from './composition.js';
import { Gateway, ResponseCache, FallbackChain, RateLimiter } from './llm/gateway.js';
import { LlmSettingsService } from './application/llm-settings-service.js';
import { IdentityService } from './application/identity-service.js';
import { RepositoryService } from './application/repository-service.js';
import { CapabilityBindingService } from './application/capability-binding-service.js';
import { AgentIdentityRepo } from './repos/agent-identity.js';
import { AgentSpecificationRepo } from './repos/agent-specification.js';
import { DurableExecutionService } from './application/durable-execution-service.js';
import { RouterModelAdapter } from './application/provider-adapters.js';
import { ToolRegistry } from './application/execution-ports.js';
import { createBuiltinToolAdapters } from './tools/builtin.js';
import { createKnowledgeToolAdapters } from './tools/knowledge.js';
import { createPlatformToolAdapters } from './tools/platform.js';
import { CaseProposalService } from './application/case-proposal-service.js';
import { Augmenter } from './agents/observer/augmenter.js';
import { FailureMiner, OBSERVER_CAPABILITY, OBSERVER_MAX_TOKENS } from './agents/observer/failure-miner.js';
import { ObserverService } from './application/observer-service.js';
import { ObserverMonitor } from './scheduler/observer-monitor.js';
import { AutoReleaseMonitor } from './scheduler/auto-release-monitor.js';
import { AutoReleaseService } from './application/auto-release-service.js';
import { pricedModelIds } from './llm/pricing.js';
import { KnowledgeService } from './application/knowledge-service.js';
import { KnowledgeCuratorAgent } from './agents/knowledge/curator.js';
import { IntentElicitationAgent } from './agents/intent/elicitation.js';
import { IntentPlanner } from './agents/planner/intent-planner.js';
import { IntentBuildService } from './application/intent-build-service.js';
import { CapabilitySettingsService } from './application/capability-settings.js';
import { IntentService } from './application/intent-service.js';
import { durableStewardRunner, intentOutcomeProgressData, IntentOutcomeService } from './application/intent-outcome-service.js';
import { Steward } from './application/steward.js';
import { ArchitectService, architectProgressData } from './application/architect-service.js';
import { ExecutionReplayService } from './application/execution-replay-service.js';
import { PreconditionGate } from './application/precondition-gate.js';
import { ExecutableAllowList } from './preconditions/executables.js';
import { createCommandRunner } from './preconditions/command-runner.js';
import { resolvePreconditionUser } from './preconditions/run-as.js';
import { ManifestRunService } from './application/manifest-run-service.js';
import { ModelTaskService, modelTaskProgressData } from './application/model-task-service.js';
import { compileTask, curationTask, decompileTask } from './application/model-tasks.js';
import { playgroundCompleteTask, playgroundSweepTask } from './application/playground-tasks.js';
import { CRITERION_VERIFIER_CAPABILITY, CRITERION_VERIFIER_MAX_TOKENS, CriterionVerifier } from './agents/intent/criterion-verifier.js';
import { AsyncEvidenceSink, EVIDENCE_SHUTDOWN_FLUSH_TIMEOUT_MS } from './observability/evidence-sink.js';
import { evidenceModelCallObserver } from './observability/model-call-observer.js';
import { LlmResponseCacheRepo } from './repos/llm-response-cache.js';
import type Database from 'better-sqlite3';
import { CostReconciliationService } from './application/cost-reconciliation-service.js';
import { AnthropicCostReport } from './llm/anthropic-cost-report.js';
import { SqliteCostLedger } from './repos/cost-ledger.js';
import { ModelCallHistoryRepo } from './repos/model-call-history.js';
import { ProviderStatusService } from './application/provider-status-service.js';
import type { CostReconciliationRepo } from './repos/cost-reconciliation.js';

/** Requests per minute per caller when `PROMPTSHEON_RATE_LIMIT_MAX` is unset. */
const DEFAULT_RATE_LIMIT_PER_MINUTE = 100;
/** How long a run's events stay readable for a stream that resumes or replays it. */
const RUN_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const COST_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000;
/** Most one red-team attack run may spend; a campaign of the full library stays within a few dollars. */
const RED_TEAM_MAX_COST_PER_ATTACK_USD = 0.25;
/** Environment the Steward's runs of intent-built agents are recorded in: they run before any release. */
const STEWARD_ENVIRONMENT = 'dev';

declare module 'fastify' {
  interface FastifyRequest {
    requestId?: string;
    requestStartTime?: number;
  }
}

/**
 * Load the Cedar policy file at boot, install it as the route gates'
 * authorizer and return it for the tool policy. The policy file is the single source of truth for
 * every authorization decision in the platform; failing to load
 * it is a fatal error.
 */
function setupPolicy(policyPath?: string): CedarAuthorizer {
  const authorizer = new CedarAuthorizer({ ...(policyPath ? { policyPath } : {}) });
  authorizer.load();
  installDefaultAuthorizer(authorizer);
  return authorizer;
}

/**
 * Build the cost forecast service from the repo bundle. Pulled
 * out of main() so the budget handler can stay terse.
 */
function buildForecastService(db: Database.Database, repos: Repos): CostForecastService {
  return new CostForecastService(db, {
    rollups: repos.costRollup,
    persistSnapshot: (snap) => repos.budget.insertForecastSnapshot(snap),
    listBudgets: (orgId) => repos.budget.listForOrg(orgId),
    updateLastAlerted: (id, ts) => repos.budget.updateLastAlerted(id, ts),
  });
}

async function main() {
  const config = loadConfig();
  validateConfig(config);
  validateProviderEnvironment(process.env, config.server.nodeEnv === 'production');
  const vaultMasterKey = vaultMasterKeyFromEnv(config.server.nodeEnv);
  const previousVaultMasterKeys = previousVaultMasterKeysFromEnv(config.server.nodeEnv);

  const db = createConnection(config);
  await runMigrations(db, migrationOptionsFromConfig(config));

  // Build every repo from the single Database handle. The
  // factory lives in src/repos/factory.ts and replaces the 41
  // manual `new XRepo(db)` calls this function used to carry.
  const repos = buildRepos(db, vaultMasterKey, previousVaultMasterKeys);
  // Before any secret is read: a wrong master key stops startup here, legacy plain keys are wrapped
  // and whatever the public development key encrypted moves onto a wrapped key.
  const vaultKeyring = repos.vault.secureKeyring();
  // Concepts saved before chunked retrieval existed have no chunks until chunked here.
  const conceptsChunked = repos.knowledge.chunks.backfill();
  // Preconditions written as one command line before they ran without a shell get their argv; one that relied on a shell is disabled.
  const preconditionConversion = repos.precondition.convertLegacyCommands();
  const repositoryService = new RepositoryService(repos.repo);
  const agentIdentities = new AgentIdentityRepo(db);
  const identityService = new IdentityService(agentIdentities);

  const auditChain = new AuditChain(db, config.server.fipsMode);
  // A capability bound to a repository file takes its next version from each merge that changes the file.
  const capabilityBindings = new CapabilityBindingService({
    bindings: repos.capabilityBinding,
    capabilities: repos.capability,
    versions: repos.version,
    manifests: repos.manifest,
    promptScans: repos.promptScan,
    repositories: repositoryService,
    branches: repos.branch,
    commits: repos.commit,
    repoStore: repos.repoStore,
    audit: auditChain,
    atomically: (work) => db.transaction(work)(),
  });
  // Decides what the platform may do on its own per organization, and records every decision about agents.
  const autonomy = new AutonomyGovernor({ store: repos.decisions, audit: auditChain, atomically: (work) => db.transaction(work).immediate() });
  // Red teaming starts on every release candidate; the service is built below, once the executor's parts exist.
  let redTeamCandidate: ((release: Release, organizationId: string) => void) | undefined;
  const releaseService = buildReleaseService(repos, auditChain, { onCandidate: (release, organizationId) => redTeamCandidate?.(release, organizationId) });
  // Canaries are judged on their sampled live traffic as well as their evaluations.
  const canaryRollbackService = new CanaryRollbackService(repos.release, repos.eval, auditChain, undefined, undefined, undefined, repos.canaryLiveScore);
  const mutationEvaluationService = new MutationEvaluationService(repos.mutationProposal, repos.evalSuite, repos.humanReview);
  // Widened to Fastify's logger type so the app keeps the default instance type the route modules accept.
  const observability = setupObservability(config);
  const loggerInstance: FastifyBaseLogger = observability.logger;
  const app = Fastify({ loggerInstance, bodyLimit: 2_097_152, frameworkErrors: sendFrameworkError });
  // Every route must state who may call it before the server will start.
  app.addHook('onRoute', requireClassifiedRoute);
  let acceptingTraffic = true;
  const canaryRollbackMonitor = new CanaryRollbackMonitor(repos.release, canaryRollbackService, app.log, autonomy);
  const alertRuleMonitor = new AlertRuleMonitor(
    new AlertEvaluator(repos.alert, new AlertSignalRepo(db), repos.eval, repos.release, app.log),
    app.log,
  );

  if (config.server.fipsMode) {
    app.log.warn('PROMPTSHEON_FIPS_MODE=true — audit chain requires a FIPS-validated Node build');
  }
  const operatorWarning = platformOperatorWarning(config);
  if (operatorWarning) app.log.warn(operatorWarning);
  if (vaultMasterKey.isDevelopmentKey()) {
    app.log.warn('PROMPTSHEON_VAULT_MASTER_KEY is not set: vault keys are wrapped under the development key, so the database alone opens every secret');
  }
  app.log.info({ ...vaultKeyring }, 'vault keyring secured');
  // Read once here so a missing or malformed key stops startup instead of leaving exports unsigned.
  const exportSigner = config.exportSigning ? await loadExportSigner(config.exportSigning) : undefined;
  if (exportSigner) {
    app.log.info({ keyId: exportSigner.verificationKey.keyId, retiredKeyIds: exportSigner.retiredVerificationKeys.map((key) => key.keyId) }, 'compliance exports are signed');
  } else if (config.server.nodeEnv === 'production') {
    app.log.warn('PROMPTSHEON_EXPORT_SIGNING_KEY_FILE is not set: compliance exports are served unsigned');
  }

  app.log.info({ corsOrigin: config.server.corsOrigin }, 'CORS configuration');
  if (conceptsChunked > 0) app.log.info({ conceptsChunked }, 'chunked existing knowledge for retrieval');
  if (preconditionConversion.converted > 0) app.log.info({ converted: preconditionConversion.converted }, 'split existing precondition commands into argv');
  for (const disabled of preconditionConversion.disabled) {
    app.log.warn({ preconditionId: disabled.id, name: disabled.name, reason: disabled.reason }, 'disabled a precondition whose command needs a shell; give it an argv to enable it again');
  }

  await app.register(cors, {
    origin: config.server.corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'Idempotency-Key',
    ],
    credentials: true,
  });

  app.addHook('onRequest', setApiSecurityHeaders);
  app.addHook('onRequest', async (request, reply) => {
    const requestIdHeader = request.headers['x-request-id'];
    const requestId = typeof requestIdHeader === 'string' && requestIdHeader || randomUUID();
    request.requestId = requestId;
    request.requestStartTime = Date.now();
    reply.header('X-Request-Id', requestId);
  });

  app.addHook('onResponse', async (request, reply) => {
    const requestId = request.requestId;
    const startTime = request.requestStartTime ?? Date.now();
    app.log.info({
      event: 'http.request.completed',
      requestId,
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      durationMs: Date.now() - startTime,
    }, 'http.request.completed');
  });

  const rateLimitPerMinute = config.server.rateLimitMax ?? DEFAULT_RATE_LIMIT_PER_MINUTE;
  await app.register(rateLimit, buildRateLimitOptions(rateLimitPerMinute));

  // Run events are journaled so a run's stream works from any server and resumes after a reconnect.
  const sseHub = new SseHub({
    journal: repos.runEvent,
    onJournalError: (error, event) => app.log.error({ err: error, eventType: event.type }, 'run event could not be journaled'),
    limits: {
      perPrincipal: config.server.sseMaxConnectionsPerPrincipal ?? DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL,
      total: config.server.sseMaxConnections ?? DEFAULT_SSE_MAX_CONNECTIONS,
    },
  });
  const settingsResolver = new SettingsResolver(
    {},
    process.env as Record<string, string>,
    repos.systemConfig,
  );
  const llmSettings = new LlmSettingsService(settingsResolver, repos.vault, repos.user, repos.membership);
  // The configured operator organization, or else the one that onboarded the install.
  const operatorOrganization = (): string | undefined => config.auth.operatorOrganizationId ?? llmSettings.platformOrganizationId();
  const platformOperator = platformOperatorCheck(operatorOrganization, (orgId, userId) => repos.membership.findOrgRole(orgId, userId));
  await llmSettings.hydrateConfig(config);

  const casStore = new CasStore(config.server.casPath);
  await casStore.init();
  repos.agentSpecification = new AgentSpecificationRepo(db, casStore);

  const policy = setupPolicy(config.server.policyFile);

  const cutoverReport = repos.manifest.ensureCutover({ createdBy: 'system-cutover' });
  app.log.info(
    {
      scanned: cutoverReport.scanned,
      migrated: cutoverReport.migrated,
      skipped: cutoverReport.skipped,
      errors: cutoverReport.errors.length,
    },
    'manifest DAG cutover complete',
  );

  // One gate for every model-call path, so concurrent calls of any kind share
  // the same caps; a path without it refuses billable calls.
  const evidenceSink = new AsyncEvidenceSink(repos.evidence);
  app.addHook('onClose', async () => {
    // A lock another process holds past the deadline must not stop the shutdown; say what it cost.
    await evidenceSink.flush(EVIDENCE_SHUTDOWN_FLUSH_TIMEOUT_MS);
    const { queued } = evidenceSink.metrics();
    if (queued > 0) app.log.error({ event: 'evidence.unwritten_at_shutdown', queued }, 'evidence.unwritten_at_shutdown');
  });
  // Counts each request's admitted model calls, so a refused request that already paid is not called harmless.
  const spendAdmissions = new SpendAdmissionScopes();
  const spendGate = new SpendGate(buildCostCap(config, db), {
    allowUnpricedModels: config.llm.allowUnpricedModels ?? false,
    onAdmitted: spendAdmissions.noteAdmission,
    // Calls outside an execution are recorded here; the executor records its own.
    observer: evidenceModelCallObserver(evidenceSink),
  });
  const evalAgent = new EvaluationAgent(config);
  const compiler = new ReasoningCompiler(config, { spend: spendGate });
  const planner = new IdeaPlannerAgent(config, { spend: spendGate });
  const llmRouter = buildLlmRouter(config);
  const toolRegistry = new ToolRegistry();
  // One tool policy decides every agent's tool calls, and the simulator asks the same one.
  const toolPolicy = new CedarToolPolicy(policy);
  const knowledgeService = new KnowledgeService({ repo: repos.knowledge });
  const platformTools = createPlatformToolAdapters({
    capabilities: repos.capability,
    releases: repos.release,
    executions: repos.execution,
    evals: repos.eval,
    datasets: repos.dataset,
    proposals: repos.decisions,
    governor: autonomy,
  });
  for (const tool of [...createBuiltinToolAdapters(), ...createKnowledgeToolAdapters(knowledgeService), ...platformTools]) toolRegistry.register(tool);
  const chaosConfig = buildChaosConfig(config);
  const secretMarkers = serverSecretMarkers(config);
  const executor = new ManifestGraphExecutor({ config, hub: sseHub, manifestRepo: repos.manifest, traceRepo: repos.trace, modelAdapter: new RouterModelAdapter(llmRouter), toolRegistry, toolPolicy, evidence: evidenceSink, canaryStrings: secretMarkers, spendGate, ...(chaosConfig ? { chaos: chaosConfig } : {}), logger: app.log, toolCallSealer: repos.vault });
  // Campaigns whose server stopped can never finish; say so instead of leaving them running. Campaigns other live
  // servers run keep beating and are kept, so this runs at startup and then every beat.
  const interruptStaleCampaigns = (): void => {
    try {
      const campaignsInterrupted = repos.redTeam.interruptRunning(new Date(Date.now() - RED_TEAM_STALE_AFTER_MS));
      if (campaignsInterrupted > 0) app.log.warn({ campaignsInterrupted }, 'red-team campaigns whose server stopped were marked interrupted');
    } catch (error) {
      app.log.error({ err: error }, 'interrupted red-team campaigns could not be reconciled');
    }
  };
  interruptStaleCampaigns();
  const campaignReconcileTimer = setInterval(interruptStaleCampaigns, RED_TEAM_HEARTBEAT_MS);
  campaignReconcileTimer.unref();
  app.addHook('onClose', async () => { clearInterval(campaignReconcileTimer); });
  // Every enabled precondition of a capability runs, without a shell, before any invocation of it, eval,
  // red-team campaign or self-evolve cycle of it: as a dedicated account when one is configured, or not at all.
  const preconditionExecutables = ExecutableAllowList.of(config.preconditions?.executables ?? []);
  const preconditionUser = resolvePreconditionUser(config.preconditions?.user);
  if (preconditionUser) app.log.info({ user: preconditionUser.user, uid: preconditionUser.uid, gid: preconditionUser.gid }, 'preconditions run as a dedicated account');
  const preconditionGate = new PreconditionGate({
    store: repos.precondition, audit: auditChain, run: createCommandRunner({ runAs: preconditionUser }), executables: preconditionExecutables,
  });
  const redTeam = new RedTeamService({
    store: repos.redTeam,
    // Each attack runs on its own executor: sandboxed tools, in-memory evidence, and in baseline runs the input defenses off.
    harness: new RedTeamHarness({
      executorFor: ({ defenses, evidence, toolPolicy: policy }) => new ManifestGraphExecutor({
        config, hub: sseHub, modelAdapter: new RouterModelAdapter(llmRouter), toolPolicy: policy, evidence, canaryStrings: secretMarkers, spendGate, logger: app.log, defenses,
      }),
      toolPolicy,
      maxCostUsdPerAttack: RED_TEAM_MAX_COST_PER_ATTACK_USD,
    }),
    versions: repos.version,
    datasets: repos.dataset,
    // The attacker agent runs on the deployment's Claude model, billed to the organization red-teaming.
    attackerFor: (organizationId, signal) => (config.llm.defaultProvider === 'anthropic'
      ? new AttackerAgent(strandsStructuredTransport(meteredClaudeModels(config, spendGate, organizationId, {
        capabilityId: RED_TEAM_ATTACKER_CAPABILITY, maxTokens: ATTACKER_MAX_TOKENS, purpose: 'red-team attacks', ...(signal ? { signal } : {}),
      })(config.llm.defaultModel), 'red-team attacks'))
      : undefined),
    tool: (name) => toolRegistry.get(name),
    logger: app.log,
    preconditions: preconditionGate,
  });
  redTeamCandidate = releaseCandidateRedTeam({ redTeam, audit: auditChain, logger: app.log });
  const autoEval = new AutoEval({ traceRepo: repos.trace, scoreRepo: repos.traceScore, router: llmRouter, judgeDefaults: { provider: config.llm.defaultProvider }, spend: spendGate });
  const agentMemory = new AgentMemoryService(repos.agentMemory, secretMarkers);
  const durableExecution = new DurableExecutionService(
    repos.executionJob,
    repos.agentSpecification!,
    executor,
    repos.executionCheckpoint,
    toolRegistry,
    undefined,
    evidenceSink,
    repos.trace,
    repos.userQuota,
    autoEval,
    config.server.autoEvalSampleRate ?? 0,
    Math.random,
    app.log,
    repos.evidence,
    agentMemory,
    // An agent whose specification allows delegation may invoke another agent of its workspace, as the policy decides.
    toolPolicy,
  );
  const goalEvolver = new GoalBasedEvolutionAgent({
    config,
    hub: sseHub,
    executor,
    cas: casStore,
    traceRepo: repos.trace,
    mutationProposalRepo: repos.mutationProposal,
    datasetRepo: repos.dataset,
    evaluationAgent: evalAgent,
    goalEvolutionRepo: repos.goalEvolution,
    spend: spendGate,
    runLeases: repos.evolutionLease,
  });
  // Runs and replays are followed after their request, from their job and its stored events.
  const manifestRuns = new ManifestRunService({
    jobs: durableExecution,
    events: { read: (organizationId, jobId) => repos.runEvent.listAfter(organizationId, jobId, 0).map((event) => event.data) },
    traces: { latestOfJob: (organizationId, jobId, since) => repos.trace.findLatestOfJobInOrg(jobId, organizationId, since)?.id ?? null },
  });
  // A replay is a durable run of the original's manifest; as it ends, its lineage and diff are recorded here.
  const replayService = new ExecutionReplayService(repos.execution, repos.manifest, durableExecution, manifestRuns, preconditionGate);
  // The settings each capability version was built with; secrets live in the vault.
  const capabilitySettings = new CapabilitySettingsService({ settings: repos.capabilityVersionSettings, vault: repos.vault });
  const executionService = new ExecutionService(
    repos.manifest,
    repos.release,
    repos.trace,
    repos.execution,
    executor,
    selectByCanary,
    durableExecution,
    // Each step of a run of an intent-built manifest is checked against the confirmed intent.
    driftReviewOf(repos.intent, new IntentDriftReviewer(config, { spend: spendGate })),
    // A manifest an intent built may call only the tools a person granted it, until each grant expires.
    (organizationId, manifestHash) => repos.intent.toolAccessOfManifestInOrg(manifestHash, organizationId, new Date().toISOString()),
    // Each granted call spends one of its grant's calls; a grant with none left refuses it.
    (organizationId, grantId) => repos.intent.spendGrantCallInOrg(grantId, organizationId, new Date().toISOString()),
    replayService,
    preconditionGate,
    // Every run carries the settings its version was built with, and one missing a value is refused before any model call.
    (organizationId, capabilityVersionId) => capabilitySettings.resolve(organizationId, capabilityVersionId),
    // A sample of each canary's live runs, and of its stable release's runs in its segment, is scored with the
    // release's scorers; judge calls go through the spend gate and are booked on the cost ledger.
    new CanaryLiveScoring({
      releases: repos.release,
      datasets: repos.dataset,
      scores: repos.canaryLiveScore,
      scorerFor: (organizationId, onSpent, signal) => evalAgent.billedTo(spendGate, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY }, onSpent, signal),
      logger: app.log,
    }),
  );
  // Manifest runs are durable jobs too: a crash or deploy resumes them on another worker.
  const durableWorker = durableExecution.createWorker({
    manifestRuns: { run: (job, context) => executionService.runAttempt(job, context) },
    // Goal evolutions are jobs too, so they outlive the request and one per manifest runs across servers.
    goalEvolutions: new GoalEvolutionJobs(goalEvolver, repos.manifest, { jobs: durableExecution, decisions: autonomy, logger: app.log }),
    // A short lease, renewed on a heartbeat, hands a dead server's jobs on within about one lease.
    ...(config.execution === undefined ? {} : { leaseMs: config.execution.leaseMs, heartbeatMs: config.execution.heartbeatMs }),
  });
  const incomingWebhooks = new IncomingWebhookService({
    repo: repos.incomingWebhook,
    vault: repos.vault,
    workspaces: repos.workspace,
    agents: repos.agentSpecification!,
    executions: durableExecution,
  });
  // Deliveries are kept for the deliveries view well past the replay window; prune hourly.
  const deliveryPruneTimer = setInterval(() => {
    try {
      incomingWebhooks.pruneDeliveries();
    } catch (error) {
      app.log.error({ err: error }, 'incoming webhook delivery pruning failed');
    }
    try {
      repos.runEvent.pruneBefore(new Date(Date.now() - RUN_EVENT_RETENTION_MS));
    } catch (error) {
      app.log.error({ err: error }, 'run event pruning failed');
    }
  }, 60 * 60 * 1000);
  deliveryPruneTimer.unref();
  app.addHook('onClose', async () => { clearInterval(deliveryPruneTimer); });
  scheduleCostReconciliation(app, config, db, repos.costReconciliation);
  durableWorker.start();
  const gateway = new Gateway({
    cache: new ResponseCache(2048, new LlmResponseCacheRepo(db), 86_400_000),
    fallback: new FallbackChain(['custom', 'anthropic', 'openai']),
    rateLimiter: new RateLimiter({ capacity: 60, refillPerSecond: 1 }),
    router: llmRouter,
    spend: spendGate,
  });
  const selfEvolve = new SelfEvolveService({
    config,
    capabilities: repos.capability,
    releases: repos.release,
    datasets: repos.dataset,
    cycles: repos.selfEvolveCycle,
    evolver: goalEvolver,
    logger: app.log,
    governor: autonomy,
    decisions: repos.decisions,
    // Cycles also try removing tools a node never calls and moving it to another priced model of its provider.
    search: { mutationKinds: ['prompt', 'tool', 'model'], modelTiers: pricedModelIds().map((modelId) => ({ provider: 'anthropic', modelId })) },
    preconditions: preconditionGate,
  });
  // Cycles whose server stopped beating are failed now and then every
  // heartbeat period, so a crashed replica's cycle does not block its
  // capability and its decision is completed; cycles other live replicas
  // run keep beating and are kept.
  const reconcileInterruptedCycles = (): void => {
    try {
      const interruptedCycles = selfEvolve.reconcileInterrupted(SELF_EVOLVE_STALE_AFTER_MS).length;
      if (interruptedCycles > 0) app.log.warn({ interruptedCycles }, 'self-evolve cycles whose server stopped were marked failed');
    } catch (error) {
      app.log.error({ err: error }, 'interrupted self-evolve cycles could not be reconciled');
    }
  };
  reconcileInterruptedCycles();
  const cycleReconcileTimer = setInterval(reconcileInterruptedCycles, SELF_EVOLVE_HEARTBEAT_MS);
  cycleReconcileTimer.unref();
  app.addHook('onClose', async () => { clearInterval(cycleReconcileTimer); });
  // The observer mines an agent's failures, turns them into cases and starts a cycle, each step within the organization's autonomy.
  const observer = new ObserverService({
    capabilities: repos.capability,
    failures: repos.observedFailures,
    datasets: repos.dataset,
    decisions: repos.decisions,
    governor: autonomy,
    agentsFor: (organizationId, onSpent) => {
      if (config.llm.defaultProvider !== 'anthropic') return undefined;
      const transport = strandsStructuredTransport(
        meteredClaudeModels(config, spendGate, organizationId, { capabilityId: OBSERVER_CAPABILITY, maxTokens: OBSERVER_MAX_TOKENS, purpose: 'failure mining', onSpent })(config.llm.defaultModel),
        'observer',
      );
      return { miner: new FailureMiner(transport), augmenter: new Augmenter(transport) };
    },
    evolution: selfEvolve,
    logger: app.log,
  });
  const observerMonitor = new ObserverMonitor({ config, capabilities: repos.capability, observer, logger: app.log });
  const selfEvolveMonitor = new SelfEvolveMonitor({
    config,
    capabilities: repos.capability,
    releases: repos.release,
    scores: repos.traceScore,
    cycles: selfEvolve,
    logger: app.log,
  });
  const mutationPromotionService = new MutationPromotionService(
    repos.mutationProposal,
    casStore,
    repos.manifest,
    repos.release,
  );
  // Takes the platform's own evaluated proposals to a canary and on to active, as far as each organization's autonomy allows.
  const autoReleaseMonitor = new AutoReleaseMonitor({
    config,
    autoRelease: new AutoReleaseService({
      capabilities: repos.capability,
      cycles: repos.selfEvolveCycle,
      proposals: repos.mutationProposal,
      promotion: mutationPromotionService,
      releases: repos.release,
      releaseService,
      canaryHealth: canaryRollbackService,
      evaluations: repos.eval,
      alerts: repos.alert,
      decisions: repos.decisions,
      governor: autonomy,
      lease: repos.evolutionLease,
      logger: app.log,
    }),
    logger: app.log,
  });
  // Sessions and snapshots stored before they named an organization go to the
  // only organization, when there is exactly one; otherwise they stay hidden.
  const legacyOrganizationId = repos.org.findSoleOrganizationId();
  const sessionImport = await importLegacySessionFiles(`${config.server.casPath}/sessions`, repos.conversationSession, legacyOrganizationId);
  if (sessionImport.imported > 0) app.log.info({ imported: sessionImport.imported }, 'session files moved into the database');
  if (sessionImport.skipped.length > 0) app.log.warn({ skipped: sessionImport.skipped }, 'session files that could not be moved into the database were left in place');

  const snapshotStore = new SnapshotStore({
    storageDir: `${config.server.casPath}/snapshots`,
    ...(legacyOrganizationId === null ? {} : { legacyOrganizationId }),
  });
  await snapshotStore.init();

  app.addHook(
    'preHandler',
    authMiddleware(config, repos.apiKey, {
      systemUserId: () => repos.user.list().find((user) => user.role === 'admin')?.id,
      ...(config.auth.svidPublicKeyPem
        ? { svid: { publicKeyPem: config.auth.svidPublicKeyPem, isRevoked: (token: string) => agentIdentities.isSvidRevoked(token) } }
        : {}),
    }),
  );
  app.addHook('preHandler', orgContextMiddleware({
    membershipRepo: repos.membership,
    systemOrganizationId: () => repos.org.findLatest()?.id,
  }));
  app.addHook('preHandler', accessMatrixGate({ platformOperator }));
  app.addHook('preHandler', createPrincipalRateLimitHook(app, rateLimitPerMinute));

  registerErrorHandler(app, { rowChanges: rowChangeCounter(db), spendAdmissions });

  const { RetentionSweeper } = await import('./scheduler/retention-sweeper.js');
  const retention = new RetentionSweeper(
    db,
    {
      append: (entry) => {
        auditChain.append({
          userId: entry.userId,
          action: entry.action,
          resource: entry.resource,
          details: entry.details,
          resourceKind: entry.resourceKind,
          resourceId: entry.resourceId,
          ...(entry.organizationId === undefined ? {} : { organizationId: entry.organizationId }),
        });
      },
    },
    () => new Date(),
    repos.evidence,
    app.log,
    autonomy,
  );
  retention.start();

  // Suite runs, external eval runs and release evaluations work in the background, each owned by
  // its rows. Rows whose server stopped beating are ended as interrupted now and then every
  // heartbeat, so a run a crash or restart cut short does not stay running; live servers' runs beat.
  // The cap on an organization's concurrent runs counts its running rows, so it holds across servers.
  const backgroundEvalRuns = new BackgroundEvalRuns({ capacity: new EvalRunCapacityRepo(db) });
  const reconcileInterruptedEvalRunRows = (): void => {
    try {
      const interruptedEvalRuns = reconcileInterruptedEvalRuns([repos.evalSuite, repos.eval]);
      if (interruptedEvalRuns > 0) app.log.warn({ interruptedEvalRuns }, 'evaluation runs whose server stopped were marked interrupted');
    } catch (error) {
      app.log.error({ err: error }, 'interrupted evaluation runs could not be reconciled');
    }
  };
  reconcileInterruptedEvalRunRows();
  const evalRunReconcileTimer = setInterval(reconcileInterruptedEvalRunRows, EVAL_RUN_HEARTBEAT_MS);
  evalRunReconcileTimer.unref();
  app.addHook('onClose', async () => { clearInterval(evalRunReconcileTimer); });

  // Evaluates a release by executing its own manifest; started by the eval schedule and on demand.
  const releaseEvaluations = new ReleaseEvaluationRunner({
    findReleaseInOrg: (releaseId, organizationId) => repos.release.findByIdInOrg(releaseId, organizationId),
    findDatasetsForCapabilityInOrg: (capabilityId, organizationId) => repos.dataset.findByCapabilityIdInOrg(capabilityId, organizationId),
    findCases: (datasetId) => repos.dataset.findCases(datasetId),
    startReleaseRuns: (data, organizationId) => repos.eval.startReleaseRuns(data, organizationId),
    updateRun: (id, data) => repos.eval.updateRun(id, data),
    addResult: (data) => repos.eval.addResult(data),
    endRuns: (ids, status, error) => repos.eval.endRuns(ids, status, error),
    heartbeatRuns: (ids) => repos.eval.heartbeatRuns(ids),
    anyRunRunning: (ids) => repos.eval.anyRunRunning(ids),
  }, (organizationId, onSpent, signal) => evalAgent.billedTo(spendGate, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY }, onSpent, signal), executor, backgroundEvalRuns, repos.eval, preconditionGate, repos.eval);
  const intentService = new IntentService({
    repo: repos.intent,
    elicitor: new IntentElicitationAgent(config, { spend: spendGate }),
    planner: new IntentPlanner(config, { spend: spendGate }),
    workspaceInOrg: (workspaceId, organizationId) => repos.workspace.findByIdInOrg(workspaceId, organizationId) !== null,
  });
  const intentBuildService = new IntentBuildService({
    intents: repos.intent,
    projects: repos.project,
    capabilities: repos.capability,
    versions: repos.version,
    manifests: repos.manifest,
    datasets: repos.dataset,
    promptScans: repos.promptScan,
    settings: capabilitySettings,
    atomically: (work) => db.transaction(work)(),
  });
  // Outcomes run as ordinary durable runs of the built agent; each criterion is verified on the deployment's Claude model.
  const steward = new Steward({
    runner: durableStewardRunner(executionService, STEWARD_ENVIRONMENT, { spend: repos.executionJob }),
    verifierFor: (organizationId, onSpent) => new CriterionVerifier(strandsStructuredTransport(
      meteredClaudeModels(config, spendGate, organizationId, { capabilityId: CRITERION_VERIFIER_CAPABILITY, maxTokens: CRITERION_VERIFIER_MAX_TOKENS, purpose: 'criterion verification', onSpent })(config.llm.defaultModel),
      'criterion verification',
    )),
  });
  const intentOutcomeService = new IntentOutcomeService({
    intents: intentService,
    builds: intentBuildService,
    steward,
    decisions: autonomy,
    // Outcomes are durable jobs; each attempt is journaled as a run event, so any server can show their progress.
    jobs: durableExecution,
    progress: {
      publish: (organizationId, jobId, event) => sseHub.broadcast(
        { type: 'progress', executionId: jobId, data: intentOutcomeProgressData(jobId, event), timestamp: new Date().toISOString() },
        organizationId,
      ),
      read: (organizationId, jobId) => repos.runEvent.listAfter(organizationId, jobId, 0).map((event) => event.data),
    },
  });
  durableExecution.serveIntentOutcomes({
    run: (job, context) => intentOutcomeService.runJob(job, context),
    timedOut: (job, cause) => intentOutcomeService.recordTimedOut(job, cause),
  });
  // The architect evaluates a build by having the same Steward deliver each of its dev cases; no release is made.
  const architectService = new ArchitectService({
    intents: intentService,
    builds: intentBuildService,
    capabilityProject: (capabilityId, organizationId) => repos.capability.findByIdInOrg(capabilityId, organizationId)?.projectId ?? null,
    projectWorkspace: (projectId, organizationId) => repos.project.findByIdInOrg(projectId, organizationId)?.workspaceId ?? null,
    datasetCases: (datasetId, organizationId) => repos.dataset.findCasesInOrg(datasetId, organizationId),
    steward,
    decisions: autonomy,
    // Architect runs are durable jobs; their progress is journaled as run events, so any server can show it.
    jobs: durableExecution,
    progress: {
      publish: (organizationId, jobId, event) => sseHub.broadcast(
        { type: 'progress', executionId: jobId, data: architectProgressData(jobId, event), timestamp: new Date().toISOString() },
        organizationId,
      ),
      read: (organizationId, jobId) => repos.runEvent.listAfter(organizationId, jobId, 0).map((event) => event.data),
    },
  });
  durableExecution.serveArchitectRuns({
    run: (job, context) => architectService.runJob(job, context),
    timedOut: (job, cause) => architectService.recordTimedOut(job, cause),
  });
  // Compiles, curations and playground calls are durable jobs too; each model call is journaled as a run event, so any server can show it.
  const modelTasks = new ModelTaskService({
    jobs: durableExecution,
    decisions: autonomy,
    logger: app.log,
    progress: {
      publish: (organizationId, jobId, event) => sseHub.broadcast(
        { type: 'progress', executionId: jobId, data: modelTaskProgressData(jobId, event), timestamp: new Date().toISOString() },
        organizationId,
      ),
      read: (organizationId, jobId) => repos.runEvent.listAfter(organizationId, jobId, 0).map((event) => event.data),
    },
    runners: {
      compile: compileTask(compiler),
      decompile: decompileTask(compiler),
      'knowledge-curation': curationTask(new KnowledgeCuratorAgent(config, { knowledge: knowledgeService, spend: spendGate, evidence: evidenceSink, toolPolicy, secretMarkers })),
      'playground-complete': playgroundCompleteTask({ gateway, sealer: repos.vault }),
      'playground-sweep': playgroundSweepTask({ gateway, sealer: repos.vault }),
    },
  });
  durableExecution.serveModelTasks({
    run: (job, context) => modelTasks.runJob(job, context),
    timedOut: (job, cause) => modelTasks.recordTimedOut(job, cause),
  });

  await registerRoutes(app, {
    nodeEnvironment: config.server.nodeEnv,
    permissionSimulator: new PermissionSimulator(toolRegistry, toolPolicy),
    isAcceptingTraffic: () => acceptingTraffic,
    scimBearerToken: config.auth.scimBearerToken,
    ...(config.auditReplica?.ingestToken === undefined ? {} : { auditReplicaIngestToken: config.auditReplica.ingestToken }),
    ...(config.metrics === undefined ? {} : { metricsToken: config.metrics.token }),
    metricsSources: {
      installMetrics: new InstallMetricsRepo(db),
      evidence: () => evidenceSink.metrics(),
      alertEvaluationFailures: () => alertRuleMonitor.failedEvaluations(),
    },
    scimOrganizationId: config.auth.scimOrganizationId,
    authEnabled: config.auth.enabled,
    db,
    workspaceRepo: repos.workspace,
    projectRepo: repos.project,
    capabilityRepo: repos.capability,
    versionRepo: repos.version,
    releaseRepo: repos.release,
    executionRepo: repos.execution,
    executionService,
    runEventRepo: repos.runEvent,
    datasetRepo: repos.dataset,
    evalRepo: repos.eval,
    evalRouteConfig: {
      allowedHosts: config.server.evalAllowedHosts ?? [],
      allowPrivateNetworks: config.server.allowPrivateNetworks ?? config.server.nodeEnv !== 'production',
    },
    backgroundEvalRuns,
    e2eSessionEnabled: config.server.e2eSessionEnabled ?? false,
    preconditionRepo: repos.precondition,
    preconditionExecutables,
    alertRepo: repos.alert,
    scheduleRepo: repos.schedule,
    sseHub,
    settingsResolver,
    llmSettings,
    platformOperator,
    evalAgent,
    spendGate,
    goalEvolver,
    selfEvolve,
    compiler,
    modelTasks,
    replayService,
    manifestRuns,
    planner,
    evidence: evidenceSink,
    manifestRepo: repos.manifest,
    releaseService,
    getActiveGoals: (organizationId) => goalEvolver.listSummaries(organizationId),
    conversationSessions: repos.conversationSession,
    snapshotStore,
    getAgent: liveAgentLookup(executor),
    membershipRepo: repos.membership,
    orgRepo: repos.org,
    incomingWebhooks,
    ...(chaosConfig ? { chaosConfig } : {}),
    auditChain,
    apiKeyRepo: repos.apiKey,
    outgoingWebhookRepo: repos.outgoingWebhook,
    releaseOverlayRepo: repos.releaseOverlay,
    userRepo: repos.user,
    llmRouter,
    providerStatus: new ProviderStatusService({ settings: llmSettings, router: llmRouter, spend: spendGate, history: new ModelCallHistoryRepo(db), evidence: evidenceSink }),
    repoDeps: {
      repositoryService,
      branchRepo: repos.branch,
      tagRepo: repos.tag,
      repoStore: repos.repoStore,
    },
    contentsDeps: {
      branchRepo: repos.branch,
      repoStore: repos.repoStore,
    },
    commitDeps: {
      branchRepo: repos.branch,
      repoStore: repos.repoStore,
      commitRepo: repos.commit,
      capabilitySync: capabilityBindings,
    },
    mrDeps: {
      branchRepo: repos.branch,
      mrRepo: repos.mergeRequest,
      repoStore: repos.repoStore,
      capabilitySync: capabilityBindings,
    },
    capabilityBindings,
    intentService,
    intentBuildService,
    intentOutcomeService,
    architectService,
    caseProposalService: new CaseProposalService({ decisions: repos.decisions, datasets: repos.dataset, governor: autonomy, atomically: (work) => db.transaction(work)() }),
    knowledgeDeps: {
      knowledge: knowledgeService,
      curations: modelTasks,
      retrieval: new KnowledgeRetrievalService({
        chunks: repos.knowledge.chunks,
        // Retrieval runs on the deployment's Claude model, billed to the organization asking.
        claudeFor: (organizationId) => {
          if (config.llm.defaultProvider !== 'anthropic') return undefined;
          const models = meteredClaudeModels(config, spendGate, organizationId, { capabilityId: KNOWLEDGE_RETRIEVAL_CAPABILITY, maxTokens: RETRIEVAL_MAX_TOKENS, purpose: 'knowledge retrieval' })(config.llm.defaultModel);
          return { text: strandsJudgeTransport(models), structured: strandsStructuredTransport(models, 'cited answer') };
        },
        producer: `promptsheon-contextualizer/${config.llm.defaultModel}`,
      }),
      adminOnly,
    },
    signingDeps: {
      repositoryService,
      commitRepo: repos.commit,
      signingKeyRepo: repos.signingKey,
      adminOnly,
    },
    suiteSubjectDeps: {
      store: {
        findProposalInOrg: (id, organizationId) => repos.mutationProposal.findInOrg(id, organizationId),
        findSuiteInOrg: (id, organizationId) => repos.evalSuite.findByIdInOrg(id, organizationId),
        findDatasetInOrg: (id, organizationId) => repos.dataset.findByIdInOrg(id, organizationId),
        findCasesInOrg: (datasetId, organizationId) => repos.dataset.findCasesInOrg(datasetId, organizationId),
        // A candidate lives in content-addressed storage; a source may be a stored manifest of the organization.
        resolveManifest: async (hash, organizationId) => {
          const read = await readCasManifest(casStore, hash);
          return read.ok ? read.manifest : repos.manifest.findByHashInOrg(hash, organizationId);
        },
      },
      executor,
      preconditions: preconditionGate,
    },
    evalSuiteDeps: {
      suiteRepo: repos.evalSuite,
      humanReviewRepo: repos.humanReview,
      datasets: repos.dataset,
      rubricGraderFor: (organizationId, signal) => new ClaudeRubricGrader(meteredRubricTransports(config, spendGate, organizationId, signal)),
    },
    vaultDeps: buildVaultRouteDeps(repos, auditChain, operatorOrganization, `${config.server.casPath}/exports`),
    retentionDeps: { sweeper: retention, auditChain, adminOnly },
    redteamDeps: { redteamRepo: repos.redteam, adminOnly },
    redTeamDeps: { service: redTeam, store: repos.redTeam },
    autonomyDeps: { governor: autonomy, decisions: repos.decisions },
    experimentDeps: { experimentRepo: repos.experiment },
    incidentDeps: { incidentRepo: repos.incident },
    featureFlagRepo: repos.featureFlag,
    traceRepo: repos.trace,
    traceScoreRepo: repos.traceScore,
    evidenceRepo: repos.evidence,
    ...(exportSigner === undefined ? {} : { exportSigner }),
    mutationProposalDeps: {
      mutationProposalRepo: repos.mutationProposal,
      promotionService: mutationPromotionService,
      evaluationService: mutationEvaluationService,
      decisions: autonomy,
    },
    autoEval,
      userAnalyticsRepo: repos.userAnalytics,
      promptCacheUsage: new SqliteCostLedger(db),
      userQuotaRepo: repos.userQuota,
    identityService,
    teamRepo: repos.team,
    orgTeamRepo: repos.orgTeam,
    ssoConfigRepo: repos.ssoConfig,
    vaultRepo: repos.vault,
    promptScanRepo: repos.promptScan,
    agentSpecificationRepo: repos.agentSpecification!,
    intentRepo: repos.intent,
    agentMemoryService: agentMemory,
    allowUnpricedModels: config.llm.allowUnpricedModels ?? false,
    durableExecutionService: durableExecution,
    canaryRollbackService,
    releaseEvaluations,
    // A suite's dataset runs are release evaluations graded by the suite.
    suiteEvaluationRunner: releaseEvaluations,
    gateway,
    budgetDeps: {
      budgetRepo: repos.budget,
      forecastService: buildForecastService(db, repos),
    },
    orgSettingsDeps: {
      orgSettingsRepo: repos.orgSettings,
      vaultRepo: repos.vault,
      adminOnly,
      auditChain,
    },
  });

  const scheduler = new Scheduler(repos.schedule, sseHub);
  scheduler.registerHandler('self-evolve', buildSelfEvolveScheduleHandler({
    workspaces: repos.workspace,
    releases: repos.release,
    cycles: selfEvolve,
    logger: app.log,
  }));
  scheduler.registerHandler('eval', buildEvalScheduleHandler({ workspaces: repos.workspace, evaluations: releaseEvaluations, history: repos.eval, alerts: sseHub, decisions: autonomy, logger: app.log }));
  scheduler.registerHandler('red-team', buildRedTeamScheduleHandler({ workspaces: repos.workspace, releases: repos.release, redTeam, campaigns: repos.redTeam, decisions: autonomy, logger: app.log }));
  scheduler.registerHandler('release-rotation', buildReleaseRotationScheduleHandler({
    workspaces: repos.workspace,
    rotations: new CanaryRotationService(repos.release, repos.eval, releaseService, auditChain, autonomy, (work) => db.transaction(work)(), undefined, canaryRollbackService),
    logger: app.log,
  }));
  scheduler.start();
  canaryRollbackMonitor.start();
  alertRuleMonitor.start();
  selfEvolveMonitor.start();
  observerMonitor.start();
  autoReleaseMonitor.start();

  const port = config.server.port;
  const host = config.server.host;
  await app.listen({ port, host });
  app.log.info({ event: 'server.started', host, port }, 'server.started');

  let shutdownStarted = false;
  const shutdown = async (signal: ShutdownSignal): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    acceptingTraffic = false;
    app.log.info({ event: 'server.stopping', signal }, 'server.stopping');
    scheduler.stop();
    canaryRollbackMonitor.stop();
    alertRuleMonitor.stop();
    selfEvolveMonitor.stop();
    await observerMonitor.stop();
    await autoReleaseMonitor.stop();
    // Running cycles and jobs record their outcome before the database closes.
    await Promise.all([selfEvolve.stop(), durableWorker.stop(), redTeam.stop(), backgroundEvalRuns.stop()]);
    retention.stop();
    sseHub.destroy();
    await app.close();
    await observability.shutdown();
    db.close();
    app.log.info({ event: 'server.stopped', signal }, 'server.stopped');
    process.exit(0);
  };
  handleShutdownSignals((signal) => {
    shutdown(signal).catch((error: unknown) => {
      app.log.error({ err: error, event: 'server.stop_failed', signal }, 'server.stop_failed');
      process.exit(1);
    });
  });
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

/**
 * Compares the cost ledger with Anthropic's bill once per settled UTC day,
 * checked hourly so a missed run catches up. Off without an Admin API key.
 */
function scheduleCostReconciliation(app: FastifyInstance, config: AppConfig, db: Database.Database, repo: CostReconciliationRepo): void {
  const settings = config.costReconciliation;
  if (!settings) {
    app.log.info('cost reconciliation is off: set PROMPTSHEON_ANTHROPIC_ADMIN_KEY to compare the cost ledger with the Anthropic bill');
    return;
  }
  const reconciliation = new CostReconciliationService({
    report: new AnthropicCostReport({
      adminApiKey: settings.anthropicAdminApiKey,
      ...(settings.anthropicApiKeyId ? { apiKeyId: settings.anthropicApiKeyId } : {}),
    }),
    ledger: new SqliteCostLedger(db),
    repo,
    log: app.log,
  });
  const run = (): void => {
    reconciliation.reconcileDue().catch((error: unknown) => app.log.error({ err: error }, 'cost reconciliation failed'));
  };
  run();
  const timer = setInterval(run, COST_RECONCILIATION_INTERVAL_MS);
  timer.unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
}
