import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireAdmin } from '../middleware/admin.js';
import type { MemberRoleLookup } from '../middleware/effective-role.js';
import { registerWorkspaceRoutes } from './workspace.js';
import { registerProjectRoutes } from './project.js';
import { registerCapabilityRoutes } from './capability.js';
import { registerVersionRoutes } from './version.js';
import { registerReleaseRoutes, type ReleaseEvaluationStarter } from './release.js';
import { registerExecutionRoutes } from './execution.js';
import { registerDatasetRoutes } from './dataset.js';
import { registerCaseProposalRoutes } from './case-proposals.js';
import type { CaseProposalService } from '../application/case-proposal-service.js';
import { registerEvalRoutes, type EvalRouteConfig } from './eval.js';
import type { SpendGate } from '../hardening/cost-caps.js';
import { registerPreconditionRoutes } from './precondition.js';
import { registerAlertRoutes } from './alert.js';
import { registerScheduleRoutes } from './schedule.js';
import { registerSettingsRoutes } from './settings.js';
import { registerProviderStatusRoutes } from './provider-status.js';
import { registerSseRoutes } from './sse.js';
import { registerSelfEvolveRoutes } from './self-evolve.js';
import type { SelfEvolveService } from '../application/self-evolve-service.js';
import { registerApprovalRoutes } from './approval.js';
import { registerCompilerRoutes } from './compiler.js';
import { registerHealthRoutes } from './health.js';
import { registerMetricsRoutes, type MetricsSources } from './metrics.js';
import { registerIdeaRoutes } from './idea.js';
import { registerGoalEvolveRoutes } from './goal-evolve.js';
import { registerManifestApprovalRoutes } from './manifest-approval.js';
import { registerGoalObservabilityRoutes } from './goals.js';
import { registerSessionRoutes } from './sessions.js';
import { registerSnapshotRoutes, type LiveAgentLookup } from './snapshots.js';
import { registerManifestHashRoutes } from './manifest-hash.js';
import { registerOrgTeamRoutes } from './org-team.js';
import { registerIncomingWebhookRoutes } from './webhooks-incoming.js';
import { registerWebhookCrudRoutes } from './webhooks-crud.js';
import { registerFeatureFlagRoutes } from './feature-flag.js';
import type { IncomingWebhookService } from '../application/incoming-webhook-service.js';
import { registerChaosRoutes } from './chaos.js';
import { AuditChain } from '../audit/chain.js';
import { registerAuditRoutes } from './audit.js';
import { AuditEntryLabeler } from '../application/audit-entry-labels.js';
import { registerUserRoutes } from './users.js';
import { registerApiKeyRoutes } from './api-keys.js';
import { registerBootstrapRoutes } from './bootstrap.js';
import type { LlmRouter } from '../llm/router.js';
import { registerRepoRoutes, type RepoDeps } from './repo.js';
import { registerContentsRoutes, type ContentsDeps } from './contents.js';
import { registerCommitRoutes, type CommitDeps } from './commits.js';
import { registerMergeRequestRoutes, type MRDeps } from './mr.js';
import { registerCapabilityBindingRoutes } from './capability-binding.js';
import type { CapabilityBindingService } from '../application/capability-binding-service.js';
import { registerSigningRoutes, type SigningDeps } from './signing.js';
import { registerKnowledgeRoutes, type KnowledgeDeps } from './knowledge.js';
import { registerIntentRoutes } from './intent.js';
import type { IntentOutcomeService } from '../application/intent-outcome-service.js';
import type { IntentService } from '../application/intent-service.js';
import type { IntentBuildService } from '../application/intent-build-service.js';
import type { ArchitectService } from '../application/architect-service.js';
import { registerEvalSuiteRoutes, type EvalSuiteRouteDeps } from './eval-suite.js';
import { registerVaultRoutes, type VaultRouteDeps } from './vault.js';
import { registerFallbackRouteDoc, registerOpenApiRoutes } from '../openapi.js';
import { registerRetentionRoutes, type RetentionRouteDeps } from './retention.js';
import { registerRedteamRoutes, type RedteamDeps } from './redteam.js';
import { registerRedTeamRoutes, type RedTeamRouteDeps } from './red-team.js';
import { registerAutonomyRoutes, type AutonomyRouteDeps } from './autonomy.js';
import { registerExperimentRoutes, type ExperimentDeps } from './experiment.js';
import { registerIncidentRoutes, type IncidentDeps } from './incident.js';
import { registerOrgSettingsRoutes, type OrgSettingsRouteDeps } from './org-settings.js';
import { registerTraceRoutes } from './trace.js';
import { registerTraceScoreRoutes } from './trace-score.js';
import { registerPlaygroundRoutes } from './playground.js';
import { registerOpenAiGatewayRoutes } from './openai-gateway.js';
import { registerAnalyticsRoutes } from './analytics.js';
import { registerTeamRoutes } from './team.js';
import { registerSecurityRoutes } from './security.js';
import { registerAuditReportRoutes } from './audit-report.js';
import { registerBudgetRoutes } from './budget.js';
import { registerUserQuotaRoutes } from './user-quotas.js';
import { registerIdentityRoutes } from './identity.js';
import { registerAgentSpecificationRoutes } from './agent-specification.js';
import { registerExecutionJobRoutes } from './execution-jobs.js';
import { registerInboxRoutes } from './inbox.js';
import { registerPermissionRoutes } from './permissions.js';
import type { PermissionSimulator } from '../application/permission-simulator.js';
import { InboxService } from '../application/inbox-service.js';
import { registerEvidenceRoutes } from './evidence.js';
import { registerRunContextRoutes } from './run-context.js';
import { registerAccessRequestRoutes } from './access-requests.js';
import { registerAgentMemoryRoutes } from './agent-memory.js';
import { registerAuthSessionRoutes } from './auth-session.js';
import type { CanaryRollbackService } from '../application/canary-rollback-service.js';
import { registerMutationProposalRoutes, type MutationProposalDeps } from './mutation-proposals.js';
import { WorkspaceService } from '../application/workspace-service.js';
import { ProjectService } from '../application/project-service.js';
import { CapabilityService } from '../application/capability-service.js';
import type { ReleaseService } from '../application/release-service.js';
import { ManifestApprovalService } from '../application/manifest-approval-service.js';
import { AuditReplicationService } from '../application/audit-replication-service.js';
import { HealthService } from '../application/health-service.js';
import { SqliteHealthProbe } from '../infrastructure/sqlite-health-probe.js';
import type { IdentityService } from '../application/identity-service.js';
import { createTraceService } from '../application/trace-service.js';
import { EvalSuiteService } from '../application/eval-suite-service.js';
import { SuiteSubjectRunner, type SubjectExecutor, type SuiteSubjectStore } from '../application/suite-subject-runner.js';
import { SuiteEvaluationService, suiteGraderFactory, type SuiteEvaluationRunner } from '../application/suite-evaluation.js';
import type { ExecutionReplayService } from '../application/execution-replay-service.js';
import type { ManifestRunService } from '../application/manifest-run-service.js';
import type { ModelTaskService } from '../application/model-task-service.js';
import { registerModelTaskRoutes } from './model-tasks.js';
import type { ExecutionService } from '../application/execution-service.js';
import type { RunEventRepo } from '../repos/run-event.js';
import type { LlmSettingsService } from '../application/llm-settings-service.js';
import type { UserRepo } from '../repos/user.js';
import type { ApiKeyRepo } from '../repos/api-key.js';
import type { OutgoingWebhookRepo } from '../repos/outgoing-webhook.js';
import type { ReleaseOverlayRepo } from '../repos/release-overlay.js';
import type { VaultRepo } from '../repos/vault.js';

import type { WorkspaceRepo } from '../repos/workspace.js';
import type { ProjectRepo } from '../repos/project.js';
import type { CapabilityRepo } from '../repos/capability.js';
import type { VersionRepo } from '../repos/version.js';
import type { ReleaseRepo } from '../repos/release.js';
import type { ExecutionRepo } from '../repos/execution.js';
import type { DatasetRepo } from '../repos/dataset.js';
import type { EvalRepo } from '../repos/eval.js';
import type { PreconditionRepo } from '../repos/precondition.js';
import type { ExecutableAllowList } from '../preconditions/executables.js';
import type { PreconditionCheck } from '../application/precondition-gate.js';
import type { AlertRepo } from '../repos/alert.js';
import type { ScheduleRepo } from '../repos/schedule.js';
import { ScheduleService } from '../application/schedule-service.js';
import type { SseHub } from '../sse/hub.js';
import type { SettingsResolver } from '../settings/resolver.js';
import type { EvaluationAgent } from '../agents/evaluation/evaluation.js';
import type { ReasoningCompiler } from '../agents/compiler/compiler.js';
import type { IdeaPlannerAgent } from '../agents/planner/index.js';
import type { ManifestRepo } from '../repos/manifest.js';
import type { GoalBasedEvolutionAgent } from '../agents/evolution/goal-evolver.js';
import type { ChaosConfig } from '../hardening/chaos.js';
import type Database from 'better-sqlite3';
import type { BudgetDeps } from './budget.js';
import type { AgentSpecificationRepo } from '../repos/agent-specification.js';
import type { DurableExecutionService } from '../application/durable-execution-service.js';
import type { EvidenceRecorder } from '../observability/evidence-sink.js';

/** Every collaborator the route modules need, assembled once by the composition root. */
export interface AppDeps {
  nodeEnvironment: string;
  isAcceptingTraffic?: () => boolean;
  scimBearerToken?: string;
  /** Token the primary's audit replicator presents; set only on an audit replica, whose ingest routes it enables. */
  auditReplicaIngestToken?: string;
  /** Bearer token for `GET /metrics`; absent means the route does not exist. */
  metricsToken?: string;
  /** Install-wide figures the metrics endpoint exports. */
  metricsSources: MetricsSources;
  scimOrganizationId?: string;
  authEnabled: boolean;
  db: Database.Database;
  workspaceRepo: WorkspaceRepo;
  projectRepo: ProjectRepo;
  capabilityRepo: CapabilityRepo;
  versionRepo: VersionRepo;
  releaseRepo: ReleaseRepo;
  releaseService: ReleaseService;
  executionRepo: ExecutionRepo;
  datasetRepo: DatasetRepo;
  /** Reviewing the cases agent runs proposed for datasets. */
  caseProposalService: CaseProposalService;
  evalRepo: EvalRepo;
  preconditionRepo: PreconditionRepo;
  /** The programs the operator allows preconditions to run (`PROMPTSHEON_PRECONDITION_EXECUTABLES`). */
  preconditionExecutables: ExecutableAllowList;
  alertRepo: AlertRepo;
  scheduleRepo: ScheduleRepo;
  sseHub: SseHub;
  settingsResolver: SettingsResolver;
  llmSettings: LlmSettingsService;
  /** Whether the caller operates the platform: only an operator changes install-wide settings. */
  platformOperator: (request: FastifyRequest) => boolean;
  evalAgent: EvaluationAgent;
  /** The process-wide gate that caps and books every model call's spend. */
  spendGate: SpendGate;
  evalRouteConfig: EvalRouteConfig;
  /** Evaluation runs working in the background on this server; shared so a cancel stops a run at once. */
  backgroundEvalRuns?: import('../application/background-eval-runs.js').BackgroundEvalRuns;
  compiler: ReasoningCompiler;
  /** Runs model tasks (compiles, curations) as durable jobs. */
  modelTasks: ModelTaskService;
  /** Replays executions as durable runs; the execution service records each replay's lineage through it. */
  replayService: ExecutionReplayService;
  /** Follows and cancels manifest runs after the request that started them. */
  manifestRuns: ManifestRunService;
  planner: IdeaPlannerAgent;
  manifestRepo: ManifestRepo;
  goalEvolver: GoalBasedEvolutionAgent;
  selfEvolve: SelfEvolveService;
  getActiveGoals: (organizationId: string) => Array<{ manifestHash: string; bestScore: number; iterations: number; lastUpdated: string }>;
  snapshotStore: import('../snapshots/store.js').SnapshotStore;
  getAgent: LiveAgentLookup;
  membershipRepo: import('../repos/org.js').MembershipRepo;
  /** Incoming webhooks: configuration and the signed public receive path. */
  incomingWebhooks: IncomingWebhookService;
  conversationSessions: import('../repos/conversation-session.js').ConversationSessionRepo;
  chaosConfig?: ChaosConfig;
  budgetDeps?: BudgetDeps;
  auditChain: AuditChain;
  apiKeyRepo: ApiKeyRepo;
  e2eSessionEnabled: boolean;
  outgoingWebhookRepo: OutgoingWebhookRepo;
  releaseOverlayRepo: ReleaseOverlayRepo;
  userRepo: UserRepo;
  orgRepo: import('../repos/org.js').OrgRepo;
  llmRouter: LlmRouter;
  /** The provider card of the settings page: status, and one-call connection tests. */
  providerStatus: import('../application/provider-status-service.js').ProviderStatusService;
  gateway: import('../llm/gateway.js').Gateway;
  repoDeps: Omit<RepoDeps, 'commitRepo' | 'signingKeyRepo' | 'auditChain'>;
  contentsDeps: Omit<ContentsDeps, 'repositoryService'>;
  commitDeps: Omit<CommitDeps, 'repositoryService'>;
  mrDeps: Omit<MRDeps, 'repositoryService' | 'commitRepo' | 'signingKeyRepo' | 'voterRole'>;
  /** Binds capabilities to repository files and serves those bindings. */
  capabilityBindings: CapabilityBindingService;
  signingDeps: SigningDeps;
  knowledgeDeps: KnowledgeDeps;
  /** Drafting, answering, reviewing, confirming and planning intents. */
  intentService: IntentService;
  /** Building confirmed intent plans and deciding the access they ask for. */
  intentBuildService: IntentBuildService;
  /** Delivering verified outcomes from built intents; the outcomes route is absent without it. */
  intentOutcomeService?: IntentOutcomeService;
  /** Planning, building and evaluating a confirmed intent in one run; the architect route is absent without it. */
  architectService?: ArchitectService;
  evalSuiteDeps: EvalSuiteRouteDeps;
  /**
   * What executed suite runs read and run on; without it a suite can only
   * grade trials a caller supplies.
   */
  suiteSubjectDeps?: { store: SuiteSubjectStore; executor: SubjectExecutor; preconditions?: PreconditionCheck };
  vaultDeps: VaultRouteDeps;
  retentionDeps: RetentionRouteDeps;
  redteamDeps: RedteamDeps;
  redTeamDeps: RedTeamRouteDeps;
  autonomyDeps: AutonomyRouteDeps;
  experimentDeps: ExperimentDeps;
  incidentDeps: IncidentDeps;
  orgSettingsDeps: OrgSettingsRouteDeps;
  featureFlagRepo: import('../repos/feature-flag.js').FeatureFlagRepo;
  traceRepo: import('../repos/trace.js').TraceRepo;
  traceScoreRepo: import('../repos/trace-score.js').TraceScoreRepo;
  evidenceRepo: import('../repos/evidence.js').EvidenceRepo;
  /** Signs the evidence export and the audit report; absent means they are served unsigned. */
  exportSigner?: import('../audit/export-signer.js').ExportSigner;
  evidence: EvidenceRecorder;
  mutationProposalDeps: MutationProposalDeps;
  autoEval: import('../observability/auto-eval.js').AutoEval;
  userAnalyticsRepo: import('../repos/user-analytics.js').UserAnalyticsRepo;
  /** Per-capability prompt-cache usage, read from the cost ledger. */
  promptCacheUsage: Pick<import('../repos/cost-ledger.js').SqliteCostLedger, 'cacheUsage'>;
  userQuotaRepo: import('../repos/user-quota.js').UserQuotaRepo;
  identityService: IdentityService;
  teamRepo: import('../repos/team.js').TeamRepo;
  orgTeamRepo: import('../repos/org.js').TeamRepo;
  ssoConfigRepo: import('../repos/team.js').SsoConfigRepo;
  vaultRepo: VaultRepo;
  promptScanRepo: import('../repos/prompt-scan.js').PromptScanRepo;
  agentSpecificationRepo: AgentSpecificationRepo;
  /** Intents' builds and access requests, read by the access-requests inspector. */
  intentRepo: Pick<import('../repos/intent.js').IntentRepo, 'accessRequestsInOrg'>;
  /** Agents' memories, read and pruned by the memory inspector. */
  agentMemoryService: Pick<import('../application/agent-memory-service.js').AgentMemoryService, 'inspect' | 'remove'>;
  /** Whether models without a verified price may run (`llm.allowUnpricedModels`). */
  allowUnpricedModels: boolean;
  durableExecutionService: DurableExecutionService;
  /** Answers what an agent's permissions would allow, by the production tool policy. */
  permissionSimulator: PermissionSimulator;
  /** Each run's stored events, read by run streams. */
  runEventRepo: RunEventRepo;
  /** Runs manifests as durable jobs; its `runAttempt` must be the queue worker's manifest-run handler. */
  executionService: ExecutionService;
  canaryRollbackService: CanaryRollbackService;
  /** Evaluates a release by executing its own manifest, on request. */
  releaseEvaluations?: ReleaseEvaluationStarter;
  /** Executes a release on a suite's datasets for the suite to grade; without it a suite only grades pasted outputs. */
  suiteEvaluationRunner?: SuiteEvaluationRunner;
}

/**
 * Resolve the SCIM bearer secret at the composition root. The known
 * development fallback is used only while authentication is off, when every
 * route is open anyway; with authentication on, a SCIM token can provision
 * admins, so one guessable from the source tree is never used, whatever the
 * environment: without a configured token SCIM is left unconfigured and
 * refuses every request. Production must name a token to boot.
 */
export function resolveScimBearerToken(
  environment: string,
  authEnabled: boolean,
  configuredToken = process.env['PROMPTSHEON_SCIM_TOKEN'],
): string | undefined {
  if (configuredToken) return configuredToken;
  if (environment === 'production') {
    throw new Error('PROMPTSHEON_SCIM_TOKEN is required in production');
  }
  return authEnabled ? undefined : 'dev-scim-token';
}

/** Registers every route module on the app with its dependencies. */
export async function registerRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  // Caller-supplied provider URLs follow the server-wide private-network switch, without the eval host allowlist.
  const providerUrlPolicy = { allowPrivateNetworks: deps.evalRouteConfig.allowPrivateNetworks };
  app.addHook('onRoute', (routeOptions) => {
    if (!routeOptions.url.startsWith('/api/') || routeOptions.url === '/api/openapi.json') return;
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    for (const method of methods) {
      const normalizedMethod = method.toLowerCase();
      switch (normalizedMethod) {
        case 'get':
        case 'post':
        case 'put':
        case 'patch':
        case 'delete':
          registerFallbackRouteDoc(normalizedMethod, routeOptions.url);
          break;
        default:
          break;
      }
    }
  });
  registerWorkspaceRoutes(app, new WorkspaceService(deps.workspaceRepo));
  registerProjectRoutes(app, new ProjectService(deps.projectRepo));
  registerCapabilityRoutes(app, new CapabilityService(deps.capabilityRepo));
  registerVersionRoutes(app, deps.versionRepo, deps.manifestRepo);
  registerReleaseRoutes(app, deps.releaseRepo, {
    manifestRepo: deps.manifestRepo,
    auditChain: deps.auditChain,
    overlayRepo: deps.releaseOverlayRepo,
    releaseService: deps.releaseService,
    signingKeyRepo: deps.signingDeps.signingKeyRepo,
    canaryRollbackService: deps.canaryRollbackService,
    ...(deps.releaseEvaluations ? { releaseEvaluations: deps.releaseEvaluations } : {}),
  });
  registerExecutionRoutes(app, {
    executionRepo: deps.executionRepo,
    executionService: deps.executionService,
      replayService: deps.replayService,
      manifestRuns: deps.manifestRuns,
      sseHub: deps.sseHub,
      evidence: deps.evidence,
      runs: {
        events: deps.runEventRepo,
        find: (organizationId, id) => deps.durableExecutionService.findJob(organizationId, id),
      },
    });
  registerDatasetRoutes(app, deps.datasetRepo, deps.auditChain);
  registerCaseProposalRoutes(app, deps.caseProposalService);
  registerEvalRoutes(app, deps.evalRepo, deps.evalAgent, deps.evalRouteConfig, deps.datasetRepo, deps.spendGate, deps.backgroundEvalRuns);
  registerPreconditionRoutes(app, { repo: deps.preconditionRepo, auditChain: deps.auditChain, executables: deps.preconditionExecutables });
  registerAlertRoutes(app, deps.alertRepo);
  registerScheduleRoutes(app, new ScheduleService(deps.scheduleRepo), deps.scheduleRepo);
  registerSettingsRoutes(app, deps.settingsResolver, {
    platformOperator: deps.platformOperator,
    outboundPolicy: providerUrlPolicy,
    onLlmSettingChanged: () => deps.llmSettings.refresh(),
  });
  registerProviderStatusRoutes(app, { service: deps.providerStatus, platformOperator: deps.platformOperator });
  registerSseRoutes(app, deps.sseHub);
  registerSelfEvolveRoutes(app, deps.selfEvolve);
  // Approver counts follow the release gate, which reads each voter's current role.
  const voterRole: MemberRoleLookup = (organizationId, userId) => deps.membershipRepo.findOrgRole(organizationId, userId);
  registerApprovalRoutes(app, { releaseRepo: deps.releaseRepo, manifestRepo: deps.manifestRepo, voterRole, audit: deps.auditChain, users: deps.userRepo });
  registerCompilerRoutes(app, deps.compiler, deps.modelTasks);
  registerModelTaskRoutes(app, deps.modelTasks);
  registerMetricsRoutes(app, deps.metricsToken, deps.metricsSources);
  registerHealthRoutes(
    app,
    new HealthService(new SqliteHealthProbe(deps.db), deps.isAcceptingTraffic),
  );
  registerIdeaRoutes(app, { planner: deps.planner });
  registerGoalEvolveRoutes(app, { evolutions: deps.durableExecutionService, manifestRepo: deps.manifestRepo });
  registerManifestApprovalRoutes(app, {
    service: new ManifestApprovalService(deps.manifestRepo, deps.auditChain, voterRole),
    manifests: deps.manifestRepo,
  });
  registerGoalObservabilityRoutes(app, {
    goalEvolver: deps.goalEvolver,
    getActiveGoals: deps.getActiveGoals,
    manifests: deps.manifestRepo,
  });
  registerSessionRoutes(app, { sessions: deps.conversationSessions });
  registerSnapshotRoutes(app, { store: deps.snapshotStore, getAgent: deps.getAgent });
  registerManifestHashRoutes(app, { manifestRepo: deps.manifestRepo, promptScanRepo: deps.promptScanRepo });
  registerOrgTeamRoutes(app, {
    orgRepo: deps.orgRepo,
    teamRepo: deps.orgTeamRepo,
    membershipRepo: deps.membershipRepo,
    auditChain: deps.auditChain,
  });
  await registerIncomingWebhookRoutes(app, { service: deps.incomingWebhooks, auditChain: deps.auditChain });
  registerWebhookCrudRoutes(app, { auditChain: deps.auditChain, repo: deps.outgoingWebhookRepo });
  registerFeatureFlagRoutes(app, { repo: deps.featureFlagRepo, auditChain: deps.auditChain, platformOperator: deps.platformOperator });
  registerAuditRoutes(app, {
    auditChain: deps.auditChain,
    replication: new AuditReplicationService(deps.auditChain),
    labeler: new AuditEntryLabeler({ users: deps.userRepo, releases: deps.releaseRepo, capabilities: deps.capabilityRepo }),
    ...(deps.auditReplicaIngestToken === undefined ? {} : { replicaIngestToken: deps.auditReplicaIngestToken }),
  });
  registerUserRoutes(app, {
    userRepo: deps.userRepo,
    auditChain: deps.auditChain,
    membershipRepo: deps.membershipRepo,
  });
  registerApiKeyRoutes(app, { apiKeyRepo: deps.apiKeyRepo, auditChain: deps.auditChain });
  registerBootstrapRoutes(app, {
    secureCookies: deps.nodeEnvironment === 'production',
    userRepo: deps.userRepo,
    orgRepo: deps.orgRepo,
    membershipRepo: deps.membershipRepo,
    llmSettings: deps.llmSettings,
    llmRouter: deps.llmRouter,
    outboundPolicy: providerUrlPolicy,
    apiKeyRepo: deps.apiKeyRepo,
    auditChain: deps.auditChain,
    e2eSessionEnabled: deps.e2eSessionEnabled,
    authEnabled: deps.authEnabled,
    platformOperator: deps.platformOperator,
  });
  registerAuthSessionRoutes(app, deps.nodeEnvironment);

  registerRepoRoutes(app, {
    ...deps.repoDeps,
    commitRepo: deps.commitDeps.commitRepo,
    signingKeyRepo: deps.signingDeps.signingKeyRepo,
    auditChain: deps.auditChain,
  });
  registerContentsRoutes(app, {
    ...deps.contentsDeps,
    repositoryService: deps.repoDeps.repositoryService,
  });
  registerCommitRoutes(app, {
    ...deps.commitDeps,
    repositoryService: deps.repoDeps.repositoryService,
  });
  registerMergeRequestRoutes(app, {
    ...deps.mrDeps,
    repositoryService: deps.repoDeps.repositoryService,
    commitRepo: deps.commitDeps.commitRepo,
    signingKeyRepo: deps.signingDeps.signingKeyRepo,
    voterRole,
  });
  registerCapabilityBindingRoutes(app, deps.capabilityBindings);
  registerSigningRoutes(app, deps.signingDeps);
  registerKnowledgeRoutes(app, deps.knowledgeDeps);
  registerIntentRoutes(app, deps.intentService, deps.intentBuildService, deps.intentOutcomeService, deps.architectService);
  const suiteGraders = suiteGraderFactory(deps.evalSuiteDeps.rubricGraderFor);
  const suiteExecution = deps.evalSuiteDeps.suiteExecution ?? new EvalSuiteService(
    deps.evalSuiteDeps.suiteRepo,
    suiteGraders,
    deps.evalSuiteDeps.humanReviewRepo,
    deps.evalSuiteDeps.runStore ?? deps.evalSuiteDeps.suiteRepo,
    deps.evalSuiteDeps.humanReviewRepo,
    deps.backgroundEvalRuns,
  );
  const subjectRunner = deps.evalSuiteDeps.subjectRunner
    ?? (deps.suiteSubjectDeps ? new SuiteSubjectRunner(deps.suiteSubjectDeps.store, deps.suiteSubjectDeps.executor, suiteExecution, deps.suiteSubjectDeps.preconditions) : undefined);
  const suiteEvaluations = deps.evalSuiteDeps.suiteEvaluations
    ?? (deps.suiteEvaluationRunner
      ? new SuiteEvaluationService({ suites: deps.evalSuiteDeps.suiteRepo, releases: deps.releaseRepo, runner: deps.suiteEvaluationRunner, graders: suiteGraders })
      : undefined);
  registerEvalSuiteRoutes(app, {
    ...deps.evalSuiteDeps, suiteExecution, ...(subjectRunner ? { subjectRunner } : {}), ...(suiteEvaluations ? { suiteEvaluations } : {}),
  });
  registerVaultRoutes(app, deps.vaultDeps);
  registerOpenApiRoutes(app);
  registerRetentionRoutes(app, deps.retentionDeps);
  registerRedteamRoutes(app, deps.redteamDeps);
  registerRedTeamRoutes(app, deps.redTeamDeps);
  registerAutonomyRoutes(app, deps.autonomyDeps);
  registerExperimentRoutes(app, deps.experimentDeps);
  registerIncidentRoutes(app, deps.incidentDeps);
  registerOrgSettingsRoutes(app, deps.orgSettingsDeps);

  if (deps.chaosConfig) {
    registerChaosRoutes(app, { chaos: deps.chaosConfig });
  }
  const traceService = createTraceService({
    traces: deps.traceRepo,
    scores: deps.traceScoreRepo,
    evaluator: deps.autoEval,
  });
  registerTraceRoutes(app, {
    service: traceService,
    requireAdmin,
  });
  registerTraceScoreRoutes(app, {
    service: traceService,
  });
  registerEvidenceRoutes(app, { repo: deps.evidenceRepo, requireAdmin, exportSigner: deps.exportSigner });
  registerRunContextRoutes(app, { executions: deps.executionRepo, versions: deps.versionRepo, traces: deps.traceRepo, evidence: deps.evidenceRepo });
  registerAccessRequestRoutes(app, deps.intentRepo);
  registerAgentMemoryRoutes(app, deps.agentMemoryService, deps.auditChain);
  registerMutationProposalRoutes(app, deps.mutationProposalDeps);
  registerPlaygroundRoutes(app, { tasks: deps.modelTasks, sealer: deps.vaultRepo, outboundPolicy: providerUrlPolicy });
  registerOpenAiGatewayRoutes(app, { gateway: deps.gateway, defaultProvider: () => deps.llmSettings.effectiveProvider() });
  registerAnalyticsRoutes(app, { repo: deps.userAnalyticsRepo, promptCache: deps.promptCacheUsage });
  registerUserQuotaRoutes(app, { quotaRepo: deps.userQuotaRepo });
  registerTeamRoutes(app, {
    teamRepo: deps.teamRepo,
    ssoConfigRepo: deps.ssoConfigRepo,
    vaultRepo: deps.vaultRepo,
    auditChain: deps.auditChain,
    userRepo: deps.userRepo,
    membershipRepo: deps.membershipRepo,
    scimBearerToken: resolveScimBearerToken(deps.nodeEnvironment, deps.authEnabled, deps.scimBearerToken),
    scimOrganizationId: deps.scimOrganizationId,
  });
  registerSecurityRoutes(app, { scanRepo: deps.promptScanRepo });
  registerAuditReportRoutes(app, { auditChain: deps.auditChain, exportSigner: deps.exportSigner });
  if (deps.budgetDeps) {
    registerBudgetRoutes(app, deps.budgetDeps);
  }
  registerIdentityRoutes(app, { service: deps.identityService });
  registerAgentSpecificationRoutes(app, {
    repo: deps.agentSpecificationRepo,
    workspaceRepo: deps.workspaceRepo,
    promptScanRepo: deps.promptScanRepo,
    allowUnpricedModels: deps.allowUnpricedModels,
  });
  registerExecutionJobRoutes(app, { service: deps.durableExecutionService, workspaceRepo: deps.workspaceRepo, auditChain: deps.auditChain });
  registerInboxRoutes(app, new InboxService(deps.durableExecutionService, deps.auditChain, deps.redTeamDeps.store));
  registerPermissionRoutes(app, deps.permissionSimulator);
}
