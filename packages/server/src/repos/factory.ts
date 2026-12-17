import type Database from 'better-sqlite3';
import { WorkspaceRepo } from './workspace.js';
import { IntentRepo } from './intent.js';
import { ProjectRepo } from './project.js';
import { RepoRepo } from './repo.js';
import { BranchRepo } from './branch.js';
import { TagRepo } from './tag.js';
import { RepoStore } from './repo-store.js';
import { CommitRepo } from './commit.js';
import { MergeRequestRepo } from './mr.js';
import { SigningKeyRepo } from './signing-key.js';
import { EvalSuiteRepo, HumanReviewRepo } from './eval-suite.js';
import { VaultRepo, LocalKms } from './vault.js';
import type { VaultMasterKey } from '../security/vault-master-key.js';
import { OrgExportService, CostRollupRepo } from './vault-extras.js';
import { CostBudgetRepo } from './budget.js';
import { TraceRepo } from './trace.js';
import { TraceScoreRepo } from './trace-score.js';
import { SelfEvolveCycleRepo } from './self-evolve-cycle.js';
import { KnowledgeRepo } from './knowledge.js';
import { UserAnalyticsRepo } from './user-analytics.js';
import { TeamRepo, SsoConfigRepo } from './team.js';
import { PromptScanRepo } from './prompt-scan.js';
import { RedteamRepo } from './redteam.js';
import { RedTeamStore } from './red-team.js';
import { DecisionStore } from './decisions.js';
import { ExperimentRepo } from './experiment.js';
import { IncidentRepo } from './incident.js';
import { OrgSettingsRepo } from './org-settings.js';
import { FeatureFlagRepo } from './feature-flag.js';
import { CapabilityRepo } from './capability.js';
import { CapabilityBindingRepo } from './capability-binding.js';
import { VersionRepo } from './version.js';
import { ReleaseRepo } from './release.js';
import { ExecutionRepo } from './execution.js';
import { DatasetRepo } from './dataset.js';
import { EvalRepo } from './eval.js';
import { ObservedFailureRepo } from './observed-failures.js';
import { PreconditionRepo } from './precondition.js';
import { CapabilityVersionSettingsRepo } from './capability-version-settings.js';
import { AlertRepo } from './alert.js';
import { ScheduleRepo } from './schedule.js';
import { ApiKeyRepo } from './api-key.js';
import { UserRepo } from './user.js';
import { SystemConfigRepo } from './system-config.js';
import { ManifestRepo } from './manifest.js';
import { OrgRepo, TeamRepo as OrgTeamRepo, MembershipRepo } from './org.js';
import { IncomingWebhookRepo } from './incoming-webhook.js';
import { OutgoingWebhookRepo } from './outgoing-webhook.js';
import { IdempotencyRepo } from './idempotency.js';
import { ReleaseOverlayRepo } from './release-overlay.js';
import { SearchRepo } from './search.js';
import type { AgentSpecificationRepo } from './agent-specification.js';
import { ExecutionJobRepo } from './execution-job.js';
import { ExecutionCheckpointRepo } from './execution-checkpoint.js';
import { ConversationSessionRepo } from './conversation-session.js';
import { AgentMemoryRepo } from './agent-memory.js';
import { RunEventRepo } from './run-event.js';
import { CostReconciliationRepo } from './cost-reconciliation.js';
import { EvolutionLeaseRepo } from './evolution-lease.js';
import { EvidenceRepo } from './evidence.js';
import { MutationProposalRepo } from './mutation-proposal.js';
import { UserQuotaRepo } from './user-quota.js';
import { CanaryLiveScoreRepo } from './canary-live-score.js';
import { GoalEvolutionRepo } from './goal-evolution.js';

/**
 * Bundle of every repo in the server. Built once from a
 * Database handle and passed to the route registrar via the
 * dependency bag.
 */
export interface Repos {
  workspace: WorkspaceRepo;
  intent: IntentRepo;
  project: ProjectRepo;
  repo: RepoRepo;
  branch: BranchRepo;
  tag: TagRepo;
  repoStore: RepoStore;
  commit: CommitRepo;
  mergeRequest: MergeRequestRepo;
  signingKey: SigningKeyRepo;
  evalSuite: EvalSuiteRepo;
  humanReview: HumanReviewRepo;
  vault: VaultRepo;
  orgExport: OrgExportService;
  costRollup: CostRollupRepo;
  budget: CostBudgetRepo;
  trace: TraceRepo;
  traceScore: TraceScoreRepo;
  selfEvolveCycle: SelfEvolveCycleRepo;
  knowledge: KnowledgeRepo;
  userAnalytics: UserAnalyticsRepo;
  team: TeamRepo;
  orgTeam: OrgTeamRepo;
  ssoConfig: SsoConfigRepo;
  promptScan: PromptScanRepo;
  redteam: RedteamRepo;
  redTeam: RedTeamStore;
  decisions: DecisionStore;
  experiment: ExperimentRepo;
  incident: IncidentRepo;
  orgSettings: OrgSettingsRepo;
  featureFlag: FeatureFlagRepo;
  capability: CapabilityRepo;
  /** Which repository file drives which capability. */
  capabilityBinding: CapabilityBindingRepo;
  version: VersionRepo;
  release: ReleaseRepo;
  execution: ExecutionRepo;
  dataset: DatasetRepo;
  eval: EvalRepo;
  /** Failures of an agent the observer mines: errored runs, failed evaluation cases and poorly judged live runs. */
  observedFailures: ObservedFailureRepo;
  precondition: PreconditionRepo;
  capabilityVersionSettings: CapabilityVersionSettingsRepo;
  alert: AlertRepo;
  schedule: ScheduleRepo;
  apiKey: ApiKeyRepo;
  user: UserRepo;
  systemConfig: SystemConfigRepo;
  manifest: ManifestRepo;
  membership: MembershipRepo;
  org: OrgRepo;
  incomingWebhook: IncomingWebhookRepo;
  outgoingWebhook: OutgoingWebhookRepo;
  releaseOverlay: ReleaseOverlayRepo;
  idempotency: IdempotencyRepo;
  search: SearchRepo;
  /** Installed by the composition root after the CAS path is initialized. */
  agentSpecification?: AgentSpecificationRepo;
  executionJob: ExecutionJobRepo;
  executionCheckpoint: ExecutionCheckpointRepo;
  conversationSession: ConversationSessionRepo;
  agentMemory: AgentMemoryRepo;
  runEvent: RunEventRepo;
  costReconciliation: CostReconciliationRepo;
  evolutionLease: EvolutionLeaseRepo;
  evidence: EvidenceRepo;
  mutationProposal: MutationProposalRepo;
  userQuota: UserQuotaRepo;
  canaryLiveScore: CanaryLiveScoreRepo;
  goalEvolution: GoalEvolutionRepo;
}

/**
 * Build every repo from a single Database handle.
 *
 * Replaces the 41 manual `new XRepo(db)` calls that used to
 * live in the composition root. Adding a new repo means
 * adding one line here plus a key in the `Repos` interface —
 * no edits to `src/index.ts`. `vaultMasterKey` wraps the vault's data
 * keys; the server passes the configured one, and only tests omit it.
 */
export function buildRepos(db: Database.Database, vaultMasterKey?: VaultMasterKey, previousVaultMasterKeys: readonly VaultMasterKey[] = []): Repos {
  // The master key wraps every vault data key; without one the KMS uses the development key.
  const vault = new VaultRepo(db, new LocalKms(db, vaultMasterKey, previousVaultMasterKeys));
  return {
    workspace: new WorkspaceRepo(db),
    intent: new IntentRepo(db),
    project: new ProjectRepo(db),
    repo: new RepoRepo(db),
    branch: new BranchRepo(db),
    tag: new TagRepo(db),
    repoStore: new RepoStore(db),
    commit: new CommitRepo(db),
    mergeRequest: new MergeRequestRepo(db),
    signingKey: new SigningKeyRepo(db),
    evalSuite: new EvalSuiteRepo(db),
    humanReview: new HumanReviewRepo(db),
    vault,
    orgExport: new OrgExportService(db, vault),
    costRollup: new CostRollupRepo(db),
    budget: new CostBudgetRepo(db),
    trace: new TraceRepo(db),
    traceScore: new TraceScoreRepo(db),
    selfEvolveCycle: new SelfEvolveCycleRepo(db),
    knowledge: new KnowledgeRepo(db),
    userAnalytics: new UserAnalyticsRepo(db),
    team: new TeamRepo(db),
    orgTeam: new OrgTeamRepo(db),
    ssoConfig: new SsoConfigRepo(db),
    promptScan: new PromptScanRepo(db),
    redteam: new RedteamRepo(db),
    redTeam: new RedTeamStore(db),
    decisions: new DecisionStore(db),
    experiment: new ExperimentRepo(db),
    incident: new IncidentRepo(db),
    orgSettings: new OrgSettingsRepo(db),
    featureFlag: new FeatureFlagRepo(db),
    capability: new CapabilityRepo(db),
    capabilityBinding: new CapabilityBindingRepo(db),
    version: new VersionRepo(db),
    release: new ReleaseRepo(db),
    execution: new ExecutionRepo(db),
    dataset: new DatasetRepo(db),
    eval: new EvalRepo(db),
    observedFailures: new ObservedFailureRepo(db),
    precondition: new PreconditionRepo(db),
    capabilityVersionSettings: new CapabilityVersionSettingsRepo(db),
    alert: new AlertRepo(db),
    schedule: new ScheduleRepo(db),
    apiKey: new ApiKeyRepo(db),
    user: new UserRepo(db),
    systemConfig: new SystemConfigRepo(db),
    manifest: new ManifestRepo(db),
    membership: new MembershipRepo(db),
    org: new OrgRepo(db),
    incomingWebhook: new IncomingWebhookRepo(db),
    outgoingWebhook: new OutgoingWebhookRepo(db),
    releaseOverlay: new ReleaseOverlayRepo(db),
    idempotency: new IdempotencyRepo(db),
    search: new SearchRepo(db),
    executionJob: new ExecutionJobRepo(db),
    executionCheckpoint: new ExecutionCheckpointRepo(db),
    conversationSession: new ConversationSessionRepo(db),
    agentMemory: new AgentMemoryRepo(db),
    runEvent: new RunEventRepo(db),
    costReconciliation: new CostReconciliationRepo(db),
    evolutionLease: new EvolutionLeaseRepo(db),
    evidence: new EvidenceRepo(db),
    mutationProposal: new MutationProposalRepo(db),
    userQuota: new UserQuotaRepo(db),
    canaryLiveScore: new CanaryLiveScoreRepo(db),
    goalEvolution: new GoalEvolutionRepo(db),
  };
}
