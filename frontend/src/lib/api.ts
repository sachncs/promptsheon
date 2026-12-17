import axios from 'axios';
import { z } from 'zod';
import {
  ManifestSchema,
  MergeRequestDiffSchema,
  PlannedDagSchema,
  ReleasePromotionChecksSchema,
  ReleaseSigningPayloadSchema,
  type KnowledgeConceptInput,
  type MergeRequestDiff,
  type ReleasePromotionChecks,
  type ReleaseSigningPayload,
} from '@promptsheon/shared/validation';
import type { Manifest } from '@promptsheon/shared';
import { IntentSpecSchema } from '@promptsheon/shared/intent-spec';
import { IntentPlanSchema } from '@promptsheon/shared/intent-plan';
import type { Execution } from '@promptsheon/shared';
import type { Schedule } from '@promptsheon/shared';
import type { Dataset, DatasetCase } from '@promptsheon/shared';
import type { AlertRule, Precondition } from '@promptsheon/shared';
import { PRECONDITION_OUTCOMES } from '@promptsheon/shared/precondition';
import type { User, UserRole } from '@promptsheon/shared';
import type { FeatureFlag } from '@promptsheon/shared';
import type { Org } from '@promptsheon/shared';

export type { Dataset, DatasetCase };
export type { AlertRule, Precondition };
export type { User, UserRole };
export type { FeatureFlag };
export type { Org };
import { clearSession } from './session';
import { arrayBufferDownload, retryWhenDatabaseBusy } from './busy-retry';
import { EvalSuiteSchema, parseCreatedEvalSuite } from './eval-suite-schema';
import type { CanaryRule } from './canary-rule';
import { CanaryLiveComparisonSchema, type CanaryLiveComparison } from './canary-live';

export class ApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(message: string, options: { status?: number | undefined; code?: string | undefined } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
  }
}

export { getErrorMessage } from './errors';

/** Default wait for a request that does not call a model. */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Wait for a request whose handler calls Claude: structured output can take
 * several model calls, each up to a minute or more on a large answer.
 */
const MODEL_CALL_TIMEOUT_MS = 130_000;
const modelCall = { timeout: MODEL_CALL_TIMEOUT_MS } as const;

const client = axios.create({
  baseURL: '/api',
  timeout: REQUEST_TIMEOUT_MS,
  headers: { 'Content-Type': 'application/json' },
});

client.interceptors.request.use((config) => {
  return config;
});

client.interceptors.response.use(
  (res) => res,
  (err) => {
    // A brief database lock is retried here, so callers and TanStack Query see only its outcome.
    const retried = retryWhenDatabaseBusy(client, err);
    if (retried) return retried;
    const status = typeof err.response?.status === 'number' ? err.response.status : undefined;
    const payload = err.response?.data?.error;
    const message = typeof payload?.message === 'string'
      ? payload.message
      : err.code === 'ECONNABORTED'
        ? 'The request timed out. Please try again.'
        : err.message || 'The request failed.';
    if (status === 401) clearSession();
    return Promise.reject(new ApiError(message, {
      status,
      code: typeof payload?.code === 'string' ? payload.code : undefined,
    }));
  },
);

export { client };

export const authApi = {
  establish: async (apiKey: string): Promise<void> => {
    await client.post('/auth/session', {}, { headers: { Authorization: `Bearer ${apiKey}` } });
  },
  logout: async (): Promise<void> => {
    await client.delete('/auth/logout');
  },
};

export interface WorkspaceRow {
  id: string;
  name: string;
  organization: string;
  createdAt: string;
  updatedAt: string;
}

export type AgentSpecificationStatus = 'draft' | 'candidate' | 'published' | 'retired';

export interface AgentSpecificationMetadata {
  hash: string;
  workspaceId: string;
  schemaVersion: string;
  parentHash: string | null;
  author: string;
  changeReason: string;
  status: AgentSpecificationStatus;
  createdAt: string;
  publishedAt: string | null;
}

export interface AgentSpecificationList {
  items: AgentSpecificationMetadata[];
  total: number;
}

export interface AgentSpecificationRecord extends AgentSpecificationMetadata {
  specification: unknown;
  security?: AgentSpecificationSecurityReport | undefined;
}

export interface AgentSpecificationSecurityFinding {
  rule: string;
  severity: 'info' | 'warn' | 'block';
  message: string;
  range?: { start: number; end: number } | undefined;
  snippet?: string | undefined;
}

export interface AgentSpecificationSecurityReport {
  verdict: 'clean' | 'warn' | 'block';
  findings: AgentSpecificationSecurityFinding[];
}

export interface AgentSpecificationDraft {
  role: string;
  objective: string;
  prompt: { system: string };
  modelPolicy: { provider: string; model: string };
  lifecycle: { owner: string };
}

export interface AgentSpecificationValidationIssue {
  code: string;
  message: string;
  path: Array<string | number>;
}

export interface AgentSpecificationDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
}

export interface VaultKeyringEntry {
  id: number;
  label: string;
  fingerprint: string;
  active: boolean;
  createdAt: string;
  rotatedAt: string | null;
}

export interface VaultSecretMetadata {
  id: string;
  organizationId: string;
  name: string;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  rotatedAt: string | null;
}

/** Outcome of rotating the platform-wide vault key; only a platform operator may rotate it. */
export interface VaultKeyRotation {
  key: VaultKeyringEntry;
  reencrypted: number;
  /** Organizations whose secrets moved onto the new key. */
  organizations: number;
}

export interface SigningKey {
  id: string;
  organizationId: string;
  label: string;
  fingerprint: string;
  publicKeyPem: string;
  createdBy: string;
  createdAt: string;
  deactivatedAt: string | null;
}

const SigningKeySchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  label: z.string().min(1),
  fingerprint: z.string().min(1),
  publicKeyPem: z.string().min(1),
  createdBy: z.string().min(1),
  createdAt: z.string(),
  deactivatedAt: z.string().nullable(),
});

const SigningKeyListSchema = z.array(SigningKeySchema);

const VaultKeyringEntrySchema = z.object({
  id: z.number().int(),
  label: z.string(),
  fingerprint: z.string(),
  active: z.boolean(),
  createdAt: z.string(),
  rotatedAt: z.string().nullable(),
});

const VaultSecretMetadataSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  name: z.string().min(1),
  fingerprint: z.string().min(1),
  createdBy: z.string().min(1),
  createdAt: z.string(),
  rotatedAt: z.string().nullable(),
});

const VaultKeyRotationSchema = z.object({
  key: VaultKeyringEntrySchema,
  reencrypted: z.number().int().nonnegative(),
  /** Organizations whose secrets moved: the keyring is platform-wide. */
  organizations: z.number().int().nonnegative(),
});

/** One day of an organization's model spend billed to one capability or platform agent. */
export interface CostRollup {
  /** A capability's id, or a platform agent's label such as `intent-planner`. */
  capabilityId: string;
  /** The capability's name; null for a platform agent's label or a capability that no longer exists. */
  capabilityName: string | null;
  /** UTC date, `YYYY-MM-DD`. */
  day: string;
  costMicros: number;
  /** Model calls booked that day. */
  calls: number;
}

export interface EvalSuite {
  id: string;
  capabilityId: string;
  repositoryId: string | null;
  name: string;
  description: string | null;
  currentVersion: number;
  passThreshold: number;
  borderlineBand: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EvalSuiteVersion {
  id: string;
  suiteId: string;
  version: number;
  graderConfig: unknown[];
  passThreshold: number;
  borderlineBand: number;
  k: number;
  n: number;
  notes: string | null;
  createdBy: string;
  createdAt: string;
}

export interface EvalSuiteRun {
  id: string;
  suiteId: string;
  suiteVersionId: string;
  n: number;
  k: number;
  /** Chance that at least one of `k` trials drawn from the run passes. */
  passAtK: number;
  /** Chance that all `k` trials drawn from the run pass. */
  passHatK: number;
  rawScore: number;
  passed: boolean;
  borderlineCount: number;
  /** `cancelled`: a person stopped it; `interrupted`: its server stopped. */
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Hash of the manifest the server executed for this run, or null when a caller supplied the trials. */
  subjectHash: string | null;
  /** Dataset whose cases the subject ran on, or null with no subject. */
  datasetId: string | null;
  /** The member who started the run; only they or an admin may cancel it. */
  startedBy: string | null;
  /** Trials graded so far, out of `n`. */
  completedTrials: number;
  /** Whether the run executed a dataset's cases, so once interrupted it can be resumed from the trials it graded. */
  resumable: boolean;
}

export interface MutationProposal {
  id: string;
  organizationId: string;
  sourceHash: string;
  candidateHash: string | null;
  mutationKind: 'prompt' | 'guardrail' | 'model' | 'routing' | 'context' | 'tool' | 'permission' | 'execution' | 'memory' | 'budget';
  changes: Record<string, unknown>;
  rationale: string;
  expectedOutcome: string;
  authorType: 'human' | 'system';
  authorId: string;
  risk: 'low' | 'medium' | 'high' | 'critical';
  confidence: number;
  baselineScore: number | null;
  candidateScore: number | null;
  evaluationStatus: 'pending' | 'passed' | 'failed';
  status: 'proposed' | 'validated' | 'approved' | 'rejected' | 'abandoned';
  evaluationRunId: string | null;
  /** The executed run of the source the candidate was measured against. */
  baselineRunId: string | null;
  decisionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  promotedReleaseId: string | null;
  promotedAt: string | null;
}

/** `cancelled` (a person stopped it) and `interrupted` (its server stopped) measured nothing. */
export type EvalRunStatus = 'running' | 'passed' | 'failed' | 'error' | 'cancelled' | 'interrupted';

export interface EvalRun {
  id: string;
  releaseId: string;
  datasetId: string;
  /**
   * `release` when the product ran the release itself and scored it with the release's scorer, the
   * only runs that can promote it; `suite` when it ran the release and an eval suite graded it;
   * `external` when a caller supplied the outputs.
   */
  source: 'release' | 'external' | 'suite';
  scorer: string;
  score: number;
  passed: number;
  failed: number;
  total: number;
  status: EvalRunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** The member who started the run; only they or an admin may cancel it. */
  startedBy: string | null;
  /** Why the run ended without a score, when it did. */
  error: string | null;
  /** On a run that continues an interrupted one, the run it continues. */
  resumedFrom?: string | undefined;
  /** On an interrupted run that was continued, the run that continues it. */
  resumedAs?: string | undefined;
  /** When retention deleted the run's case results; an interrupted run whose results are gone cannot be resumed. */
  resultsPurgedAt?: string | undefined;
  /** On a run of a release evaluation that started afresh, why the interrupted evaluation before it could not be continued. */
  freshStartReason?: string | undefined;
  /** On a `suite` run, the suite that graded it; absent once the suite is deleted. */
  suiteId?: string | undefined;
  /** On a `suite` run, the suite version whose graders and threshold it used. */
  suiteVersionId?: string | undefined;
}

/**
 * An eval run as the run lists give it: with the names of the capability, release and dataset it
 * evaluated, and whether that dataset is sealed (its results are for admins only).
 */
export interface EvalRunListItem extends EvalRun {
  capabilityId: string;
  capabilityName: string;
  releaseVersion: number;
  releaseEnvironment: string;
  /** Null when the dataset is gone. */
  datasetName: string | null;
  datasetSealed: boolean;
  /** On a `suite` run whose suite still exists, the suite's name. */
  suiteName?: string | undefined;
}

/** A dataset an eval suite runs through the agent; `caseCount` is null for a sealed one read by a member who is not an admin. */
export interface SuiteDataset {
  id: string;
  name: string;
  sealed: boolean;
  caseCount: number | null;
}

/** The release running a suite's datasets executes: the capability's current version. */
export interface SuiteRunRelease {
  id: string;
  capabilityVersion: number;
  environment: string;
  status: string;
}

/** A suite with its versions, the datasets it runs, and the release running them would execute (null when there is none). */
export interface EvalSuiteDetail {
  suite: EvalSuite;
  versions: EvalSuiteVersion[];
  datasets: SuiteDataset[];
  release: SuiteRunRelease | null;
}

/** The dataset case a result scored, as it reads now. */
export interface EvalResultCase {
  inputs: string;
  expected: string;
  description: string;
}

export interface EvalResult {
  id: string;
  runId: string;
  caseId: string | null;
  seq: number;
  passed: boolean;
  actual: string;
  error: string;
  latencyMs: number;
  /** The case it scored; null when the case was removed since, absent where the server does not say. */
  case?: EvalResultCase | null | undefined;
}

export type MergeRequestStatus = 'open' | 'merged' | 'closed';

export interface MergeRequest {
  id: string;
  repositoryId: string;
  number: number;
  title: string;
  description: string | null;
  sourceBranch: string;
  targetBranch: string;
  sourceCommitOid: string;
  mergeCommitOid: string | null;
  authorId: string;
  status: MergeRequestStatus;
  approvedBy: string[];
  requestedReviewers: string[];
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
}

export interface MergeRequestApproval {
  mergeRequestId: string;
  userId: string;
  decision: 'approve' | 'request_changes';
  commentId: string | null;
  createdAt: string;
}

export interface MergeRequestComment {
  id: string;
  mergeRequestId: string;
  authorId: string;
  path: string | null;
  body: string;
  createdAt: string;
}

export interface CapabilityVersion {
  id: string;
  capabilityId: string;
  version: number;
  manifest: string;
  manifestHash: string;
  createdAt: string;
  createdBy: string;
  /** The repository, commit and path a capability's repository binding made this version from. */
  sourceRepositoryId?: string | null | undefined;
  sourceCommitOid?: string | null | undefined;
  sourcePath?: string | null | undefined;
}

export interface CapabilityManifestResponse {
  id: string;
  hash: string;
  manifest: unknown;
  capabilityId: string;
  capabilityVersion: number;
  createdAt: string;
  createdBy: string;
  size: number;
}

export interface SearchResult {
  kind: string;
  resourceId: string;
  title: string;
  body: string;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'active' | 'resolved';

export interface Alert {
  id: string;
  ruleId: string | null;
  ruleName: string;
  severity: AlertSeverity;
  status: AlertStatus;
  message: string;
  details: string | null;
  triggeredAt: string;
  resolvedAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}

/** Outcome of a self-evolve cycle; `running` until it finishes. */
export type SelfEvolveCycleStatus = 'running' | 'healthy' | 'proposed' | 'no_improvement' | 'failed' | 'cancelled';

/** One self-evolve cycle. Times are epoch milliseconds. */
export interface SelfEvolveCycle {
  id: string;
  trigger: 'manual' | 'regression' | 'schedule' | 'observer';
  status: SelfEvolveCycleStatus;
  releaseId: string;
  sourceHash: string;
  baselineScore: number | null;
  candidateScore: number | null;
  candidateHash: string | null;
  proposalId: string | null;
  costUsd: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  /** The member who started it; null when the platform did. */
  startedBy: string | null;
  /** Who asked to cancel it while it ran; it stops on the server running it within about a second. */
  cancelRequestedBy: string | null;
}

/** A capability's self-evolve loop as the server reports it. */
export interface SelfEvolveState {
  /** Both the server switch and the capability setting allow cycles. */
  enabled: boolean;
  status: 'idle' | SelfEvolveCycleStatus;
  cycleCount: number;
  lastEvalScore?: number | undefined;
  lastRevisionHash?: string | undefined;
  lastProposalId?: string | undefined;
  lastError?: string | undefined;
  /** Epoch ms when the cooldown allows the next cycle. */
  nextEligibleAt?: number | undefined;
  lastCycle?: SelfEvolveCycle | undefined;
}

export interface GoalSummary {
  manifestHash: string;
  bestScore: number;
  iterations: number;
  lastUpdated: string;
}

export interface GoalHistoryEntry {
  iteration: number;
  score: number;
  cost: number;
  revised: boolean;
  timestamp: string;
}

export interface GoalSnapshot {
  iteration: number;
  manifestHash: string;
  score: number;
  timestamp: string;
}

export interface GoalDetail {
  manifestHash: string;
  bestScore: number;
  bestManifestHash: string;
  iterations: number;
  totalCost: number;
  snapshots: GoalSnapshot[];
  history: GoalHistoryEntry[];
}

/** One goal evolution of a manifest, run as a durable job. */
export interface GoalEvolutionRun {
  jobId: string;
  state: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'timed-out' | 'partially-completed';
  /** The member who started it, who may cancel it, as an admin may. */
  startedBy: string | null;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

export interface SecurityFinding {
  rule: string;
  severity: 'info' | 'warn' | 'block';
  message: string;
  snippet: string | null;
  range: { start: number; end: number } | null;
}

export interface SecurityScanResult {
  verdict: 'clean' | 'warn' | 'block';
  findings: SecurityFinding[];
}

export interface SecurityScanSummary {
  orgId: string;
  days: number;
  total: number;
  byVerdict: { clean: number; warn: number; block: number };
}

export interface SettingItem {
  key: string;
  value: unknown;
}

export type ApiKeyRole = 'admin' | 'editor' | 'reader' | 'system';

export interface ApiKeySummary {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  role: ApiKeyRole;
  expiresAt: string | null;
  lastUsed: string | null;
  createdAt: string;
  revoked: boolean;
}

export interface IssuedApiKey {
  key: string;
  id: string;
  name: string;
}

export interface WebhookSubscription {
  id: string;
  organizationId: string;
  label: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Capability {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  selfEvolveEnabled: boolean;
  selfEvolveMinScore: number;
  selfEvolveMaxRevisions: number;
  selfEvolveCooldownSec: number;
  selfEvolveTargetEnv: string;
  selfEvolveDatasetId: string;
}

export interface Project {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export type ReleaseStatus = 'draft' | 'review' | 'approved' | 'canary' | 'active' | 'rolled_back';
export type ReleaseEnvironment = 'dev' | 'staging' | 'prod';

export interface Release {
  id: string;
  capabilityId: string;
  capabilityVersion: number;
  capabilityVersionId: string | null;
  manifest: string;
  environment: ReleaseEnvironment;
  status: ReleaseStatus;
  approvedBy: string;
  replacesReleaseId: string | null;
  createdAt: string;
  createdBy: string;
  activatedAt: string | null;
  canaryPercent: number;
  /** Seconds back the canary monitor and rotation look for evaluations; null: the newest, however old. */
  canaryWindowSeconds?: number | null | undefined;
  /** The canary rule's segment expression; null: every request. */
  canarySegmentExpr?: string | null | undefined;
  /** Share (0-1) of live runs scored for the live-traffic comparison; null: the default. */
  canaryLiveSampleRate?: number | null | undefined;
  signature?: string | null | undefined;
  signedKeyId?: string | null | undefined;
  signedAt?: string | null | undefined;
}

export type ApprovalVote = 'approve' | 'reject';

export interface ApprovalEntry {
  userId: string;
  vote: ApprovalVote;
  comment: string;
  createdAt: string;
  /** Display name of the voter, when the server could resolve it in the organization. */
  voterName?: string | null | undefined;
}

export interface ApprovalSummary {
  releaseId: string;
  manifestHash?: string | undefined;
  distinctApprovers: number;
  approvals: ApprovalEntry[];
}

export interface PendingApprovalSummary {
  releaseId: string;
  manifestHash: string;
  approvals: ApprovalEntry[];
  updatedAt: string;
}

export interface AuditEntry {
  id: string;
  userId: string;
  action: string;
  resource: string;
  details: string;
  timestamp: string;
  entryHash: string;
  resourceKind: string;
  resourceId: string;
  /** Display name of the actor, when the server could resolve it in the organization. */
  actorName?: string | null | undefined;
  /** What the entry is about in words (`City namer v2 · production`), when the server could name it. */
  resourceLabel?: string | null | undefined;
  /** The capability the resource belongs to, when it belongs to one. */
  capabilityId?: string | null | undefined;
}

export type { Execution };
export type { Schedule };

const CostRollupSchema = z.object({
  capabilityId: z.string(),
  capabilityName: z.string().nullable(),
  day: z.string(),
  costMicros: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
});

const EvalSuiteVersionSchema = z.object({
  id: z.string(),
  suiteId: z.string(),
  version: z.number().int().positive(),
  graderConfig: z.array(z.unknown()),
  passThreshold: z.number().min(0).max(1),
  borderlineBand: z.number().min(0).max(1),
  k: z.number().int().nonnegative(),
  n: z.number().int().nonnegative(),
  notes: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
});

const EvalSuiteRunSchema = z.object({
  id: z.string(),
  suiteId: z.string(),
  suiteVersionId: z.string(),
  n: z.number().int().positive(),
  k: z.number().int().positive(),
  passAtK: z.number().min(0).max(1),
  passHatK: z.number().min(0).max(1),
  rawScore: z.number().min(0).max(1),
  passed: z.boolean(),
  borderlineCount: z.number().int().nonnegative(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  subjectHash: z.string().nullable(),
  datasetId: z.string().nullable(),
  startedBy: z.string().nullable(),
  completedTrials: z.number().int().nonnegative(),
  resumable: z.boolean(),
});

/** A suite run as the start and cancel routes answer it. */
const EvalSuiteRunEnvelopeSchema = z.object({ run: EvalSuiteRunSchema });

const EvalSuiteTrialResultSchema = z.object({
  id: z.string(),
  runId: z.string(),
  seq: z.number().int().nonnegative(),
  caseId: z.string(),
  passed: z.boolean(),
  weightedScore: z.number().min(0).max(1),
  trial: z.record(z.string(), z.unknown()),
  graderResult: z.record(z.string(), z.unknown()),
});

const EvalGateSuiteSchema = z.object({
  suiteId: z.string(),
  suiteName: z.string(),
  ok: z.boolean(),
  rawScore: z.number().min(0).max(1),
  threshold: z.number().min(0).max(1),
  judgeCalibration: z.enum(['insufficient', 'calibrated', 'miscalibrated']).optional(),
});

/** A suite's model judge measured against people's labels, with the trials still awaiting a label. */
const JudgeCalibrationSchema = z.object({
  suiteId: z.string(),
  usesModelJudge: z.boolean(),
  kappaFloor: z.number(),
  minimumLabels: z.number().int(),
  status: z.enum(['insufficient', 'calibrated', 'miscalibrated']),
  labels: z.number().int().min(0),
  agreement: z.number().min(0).max(1),
  kappa: z.number().nullable(),
  open: z.array(z.object({ id: z.string(), caseId: z.string(), runId: z.string(), output: z.string() })),
});

/** A suite's judge calibration as the server reports it. */
export type JudgeCalibration = z.infer<typeof JudgeCalibrationSchema>;

const EvalGateSummarySchema = z.object({
  ok: z.boolean(),
  score: z.number().min(0).max(1),
  regressions: z.array(EvalGateSuiteSchema),
  suites: z.array(EvalGateSuiteSchema),
});

const MutationProposalSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  sourceHash: z.string(),
  candidateHash: z.string().nullable(),
  mutationKind: z.enum(['prompt', 'guardrail', 'model', 'routing', 'context', 'tool', 'permission', 'execution', 'memory', 'budget']),
  changes: z.record(z.string(), z.unknown()),
  rationale: z.string(),
  expectedOutcome: z.string(),
  authorType: z.enum(['human', 'system']),
  authorId: z.string(),
  risk: z.enum(['low', 'medium', 'high', 'critical']),
  confidence: z.number().min(0).max(1),
  baselineScore: z.number().min(0).max(1).nullable(),
  candidateScore: z.number().min(0).max(1).nullable(),
  evaluationStatus: z.enum(['pending', 'passed', 'failed']),
  status: z.enum(['proposed', 'validated', 'approved', 'rejected', 'abandoned']),
  evaluationRunId: z.string().nullable(),
  baselineRunId: z.string().nullable(),
  decisionReason: z.string().nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  promotedReleaseId: z.string().nullable(),
  promotedAt: z.string().nullable(),
});

const EvalRunSchema = z.object({
  id: z.string(),
  releaseId: z.string(),
  datasetId: z.string(),
  source: z.enum(['release', 'external', 'suite']),
  scorer: z.string(),
  score: z.number().min(0).max(1),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  status: z.enum(['running', 'passed', 'failed', 'error', 'cancelled', 'interrupted']),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  startedBy: z.string().nullable(),
  error: z.string().nullable(),
  resumedFrom: z.string().optional(),
  resumedAs: z.string().optional(),
  resultsPurgedAt: z.string().optional(),
  freshStartReason: z.string().optional(),
  suiteId: z.string().optional(),
  suiteVersionId: z.string().optional(),
});

const EvalRunListItemSchema = EvalRunSchema.extend({
  capabilityId: z.string(),
  capabilityName: z.string(),
  releaseVersion: z.number().int(),
  releaseEnvironment: z.string(),
  datasetName: z.string().nullable(),
  datasetSealed: z.boolean(),
  suiteName: z.string().optional(),
});

const SuiteDatasetSchema = z.object({
  id: z.string(),
  name: z.string(),
  sealed: z.boolean(),
  caseCount: z.number().int().nonnegative().nullable(),
});

const SuiteRunReleaseSchema = z.object({
  id: z.string(),
  capabilityVersion: z.number().int(),
  environment: z.string(),
  status: z.string(),
});

/** What setting a suite's datasets answers: the datasets it now runs and the release they would run on. */
const SuiteRunTargetSchema = z.object({ datasets: z.array(SuiteDatasetSchema), release: SuiteRunReleaseSchema.nullable() });

/** An eval run as the start and cancel routes answer it. */
const EvalRunEnvelopeSchema = z.object({ run: EvalRunSchema });

const EvalResultSchema = z.object({
  id: z.string(),
  runId: z.string(),
  caseId: z.string().nullable(),
  seq: z.number().int().nonnegative(),
  passed: z.boolean(),
  actual: z.string(),
  error: z.string(),
  latencyMs: z.number().nonnegative(),
  case: z.object({ inputs: z.string(), expected: z.string(), description: z.string() }).nullable().optional(),
});

const MergeRequestSchema = z.object({
  id: z.string(),
  repositoryId: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  description: z.string().nullable(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  sourceCommitOid: z.string(),
  mergeCommitOid: z.string().nullable(),
  authorId: z.string(),
  status: z.enum(['open', 'merged', 'closed']),
  approvedBy: z.array(z.string()),
  requestedReviewers: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.string().nullable(),
});

const MergeRequestApprovalSchema = z.object({
  mergeRequestId: z.string(),
  userId: z.string(),
  decision: z.enum(['approve', 'request_changes']),
  commentId: z.string().nullable(),
  createdAt: z.string(),
});

const MergeRequestCommentSchema = z.object({
  id: z.string(),
  mergeRequestId: z.string(),
  authorId: z.string(),
  path: z.string().nullable(),
  body: z.string(),
  createdAt: z.string(),
});

const CapabilityVersionSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  version: z.number().int().positive(),
  manifest: z.string(),
  manifestHash: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  /** The repository commit and path a version was made from, when a capability's repository binding made it. */
  sourceRepositoryId: z.string().nullish(),
  sourceCommitOid: z.string().nullish(),
  sourcePath: z.string().nullish(),
});

const CapabilityManifestResponseSchema = z.object({
  id: z.string(),
  hash: z.string(),
  manifest: z.unknown(),
  capabilityId: z.string(),
  capabilityVersion: z.number().int().positive(),
  createdAt: z.string(),
  createdBy: z.string(),
  size: z.number().int().nonnegative(),
});

const SearchResultSchema = z.object({
  kind: z.string(),
  resourceId: z.string(),
  title: z.string(),
  body: z.string(),
});

const AlertSchema = z.object({
  id: z.string(),
  ruleId: z.string().nullable(),
  ruleName: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  status: z.enum(['active', 'resolved']),
  message: z.string(),
  details: z.string().nullable(),
  triggeredAt: z.string(),
  resolvedAt: z.string().nullable(),
  acknowledgedAt: z.string().nullable(),
  acknowledgedBy: z.string().nullable(),
});

const SelfEvolveCycleStatusSchema = z.enum(['running', 'healthy', 'proposed', 'no_improvement', 'failed', 'cancelled']);

const SelfEvolveCycleSchema = z.object({
  id: z.string(),
  trigger: z.enum(['manual', 'regression', 'schedule', 'observer']),
  status: SelfEvolveCycleStatusSchema,
  releaseId: z.string(),
  sourceHash: z.string(),
  baselineScore: z.number().nullable(),
  candidateScore: z.number().nullable(),
  candidateHash: z.string().nullable(),
  proposalId: z.string().nullable(),
  costUsd: z.number(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  startedBy: z.string().nullable(),
  cancelRequestedBy: z.string().nullable(),
});

const SelfEvolveStateSchema = z.object({
  enabled: z.boolean(),
  status: z.union([z.literal('idle'), SelfEvolveCycleStatusSchema]),
  cycleCount: z.number().int().nonnegative(),
  lastEvalScore: z.number().optional(),
  lastRevisionHash: z.string().optional(),
  lastProposalId: z.string().optional(),
  lastError: z.string().optional(),
  nextEligibleAt: z.number().optional(),
  lastCycle: SelfEvolveCycleSchema.optional(),
});

const SelfEvolveRunSchema = z.object({ cycle: SelfEvolveCycleSchema, state: SelfEvolveStateSchema });
const SelfEvolveHistorySchema = z.object({ cycles: z.array(SelfEvolveCycleSchema) });
const SelfEvolveCancelSchema = z.object({ cycle: SelfEvolveCycleSchema });

const GoalSummarySchema = z.object({
  manifestHash: z.string(),
  bestScore: z.number(),
  iterations: z.number().int().nonnegative(),
  lastUpdated: z.string(),
});

const GoalHistoryEntrySchema = z.object({
  iteration: z.number().int().nonnegative(),
  score: z.number(),
  cost: z.number(),
  revised: z.boolean(),
  timestamp: z.string(),
});

const GoalSnapshotSchema = z.object({
  iteration: z.number().int().nonnegative(),
  manifestHash: z.string(),
  score: z.number(),
  timestamp: z.string(),
});

const GoalDetailSchema = z.object({
  manifestHash: z.string(),
  bestScore: z.number(),
  bestManifestHash: z.string(),
  iterations: z.number().int().nonnegative(),
  totalCost: z.number(),
  snapshots: z.array(GoalSnapshotSchema),
  history: z.array(GoalHistoryEntrySchema),
});

const GoalEvolutionRunSchema = z.object({
  jobId: z.string(),
  state: z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed']),
  startedBy: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  error: z.string().nullable(),
});

const SecurityFindingSchema = z.object({
  rule: z.string(),
  severity: z.enum(['info', 'warn', 'block']),
  message: z.string(),
  snippet: z.string().optional(),
  range: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).optional(),
});

const SecurityScanResultSchema = z.object({
  verdict: z.enum(['clean', 'warn', 'block']),
  findings: z.array(SecurityFindingSchema),
});

const SecurityScanSummarySchema = z.object({
  orgId: z.string(),
  days: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  byVerdict: z.object({
    clean: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    block: z.number().int().nonnegative(),
  }),
});

const SettingItemSchema = z.object({
  key: z.string().min(1),
  value: z.unknown(),
});

const ApiKeySummarySchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string(),
  keyPrefix: z.string().min(1),
  role: z.enum(['admin', 'editor', 'reader', 'system']),
  expiresAt: z.string().nullable(),
  lastUsed: z.string().nullable(),
  createdAt: z.string(),
  revoked: z.boolean(),
});

const IssuedApiKeySchema = z.object({
  key: z.string().min(1),
  id: z.string().min(1),
  name: z.string(),
});

const WebhookSubscriptionSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  label: z.string().min(1),
  url: z.string().url(),
  events: z.array(z.string().min(1)),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().min(1),
});

const UserSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  name: z.string().min(1),
  role: z.enum(['admin', 'editor', 'reader', 'system']),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const FeatureFlagSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
  description: z.string(),
  value: z.unknown(),
  updatedAt: z.string(),
});

function parseSelfEvolve<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid self-evolve data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

const AlertRuleSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  enabled: z.boolean(),
  threshold: z.number(),
  duration: z.number(),
  window: z.number(),
  config: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const PreconditionSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  name: z.string(),
  argv: z.array(z.string()),
  command: z.string(),
  timeoutSec: z.number(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  lastCheck: z.object({
    outcome: z.enum(PRECONDITION_OUTCOMES),
    checkedAt: z.string(),
    detail: z.string(),
    exitCode: z.number().nullable(),
    durationMs: z.number().nullable(),
  }).nullable(),
});

const CapabilitySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  description: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  selfEvolveEnabled: z.boolean(),
  selfEvolveMinScore: z.number().min(0).max(1),
  selfEvolveMaxRevisions: z.number().int().nonnegative(),
  selfEvolveCooldownSec: z.number().int().nonnegative(),
  selfEvolveTargetEnv: z.string(),
  selfEvolveDatasetId: z.string(),
});

const ProjectSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  description: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ReleaseSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  capabilityVersion: z.number().int().positive(),
  capabilityVersionId: z.string().nullable(),
  manifest: z.string(),
  environment: z.enum(['dev', 'staging', 'prod']),
  status: z.enum(['draft', 'review', 'approved', 'canary', 'active', 'rolled_back']),
  approvedBy: z.string(),
  replacesReleaseId: z.string().nullable(),
  createdAt: z.string(),
  createdBy: z.string(),
  activatedAt: z.string().nullable(),
  canaryPercent: z.number().int().min(0).max(100),
  canaryWindowSeconds: z.number().int().positive().nullable().optional(),
  canarySegmentExpr: z.string().nullable().optional(),
  canaryLiveSampleRate: z.number().min(0).max(1).nullable().optional(),
  signature: z.string().nullable().optional(),
  signedKeyId: z.string().nullable().optional(),
  signedAt: z.string().nullable().optional(),
});

/** The release a rollback would bring back, as `GET /api/releases/:id/rollback-target` names it. */
export interface RollbackTarget {
  id: string;
  capabilityVersion: number;
  environment: string;
  status: string;
}

const RollbackTargetResponseSchema = z.object({
  releaseId: z.string(),
  target: z.object({ id: z.string(), capabilityVersion: z.number().int(), environment: z.string(), status: z.string() }).nullable(),
});

const CanaryAssessmentSchema = z.object({
  action: z.enum(['no_action', 'rolled_back', 'rollback_failed']),
  reason: z.string(),
  releaseId: z.string(),
  targetReleaseId: z.string().optional(),
  evaluationId: z.string().optional(),
});

const ApprovalEntrySchema = z.object({
  userId: z.string(),
  vote: z.enum(['approve', 'reject']),
  comment: z.string(),
  createdAt: z.string(),
  voterName: z.string().nullable().optional(),
});

const ApprovalSummarySchema = z.object({
  releaseId: z.string(),
  manifestHash: z.string().optional(),
  distinctApprovers: z.number().int().nonnegative(),
  approvals: z.array(ApprovalEntrySchema),
});

const ApprovalVoteResponseSchema = z.object({
  releaseId: z.string(),
  decision: z.enum(['approve', 'reject']),
  comment: z.string().optional(),
  distinctApprovers: z.number().int().nonnegative(),
  approvals: z.array(ApprovalEntrySchema),
});

const PendingApprovalSummarySchema = z.object({
  releaseId: z.string(),
  manifestHash: z.string(),
  approvals: z.array(ApprovalEntrySchema),
  updatedAt: z.string(),
});

function assertManifest(value: unknown): asserts value is Manifest {
  const parsed = ManifestSchema.safeParse(value);
  if (!parsed.success) throw new ApiError('The server returned invalid manifest data.', { code: 'INVALID_RESPONSE' });
}

const AuditEntrySchema = z.object({
  id: z.string(),
  userId: z.string(),
  action: z.string(),
  resource: z.string(),
  details: z.string(),
  timestamp: z.string(),
  entryHash: z.string(),
  resourceKind: z.string(),
  resourceId: z.string(),
  // Names the server resolves in the caller's organization; absent from older servers.
  actorName: z.string().nullable().optional(),
  resourceLabel: z.string().nullable().optional(),
  capabilityId: z.string().nullable().optional(),
});

const ExecutionSchema = z.object({
  id: z.string(),
  capabilityVersionId: z.string().nullable(),
  timestamp: z.string(),
  inputs: z.string(),
  outputs: z.string(),
  model: z.string(),
  provider: z.string(),
  latencyMs: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  error: z.string(),
  traceId: z.string(),
  environment: z.string(),
  replayOf: z.string().nullable(),
  replayCount: z.number().int().nonnegative(),
  inputHash: z.string().nullable(),
});

/** A manifest run's trace, as `POST /api/executions` answers it and a durable run keeps it. */
export const ExecutionRunResponseSchema = z.object({
  executionId: z.string(),
  manifestHash: z.string(),
  status: z.enum(['completed', 'failed', 'cancelled']),
  startedAt: z.string(),
  endedAt: z.string(),
  nodeResults: z.record(z.string(), z.object({ output: z.string() })),
  totalCost: z.number().nonnegative(),
  totalLatencyMs: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  error: z.string().optional(),
  pickedReleaseId: z.string().nullable(),
  preview: z.boolean(),
});

const ExecutionReplaySchema = z.object({
  id: z.string(),
  originalExecutionId: z.string(),
  replayExecutionId: z.string().nullable(),
  outcome: z.enum(['started', 'completed', 'diverged', 'failed']),
  inputsMatch: z.boolean(),
  manifestMatch: z.boolean(),
  modelMatch: z.boolean(),
  environmentMatch: z.boolean(),
  diffSummary: z.string().nullable(),
  createdAt: z.string(),
});

const ReplayDiffSummarySchema = z.object({
  addedNodes: z.array(z.string()),
  removedNodes: z.array(z.string()),
  changedNodes: z.array(z.object({
    nodeId: z.string(),
    originalOutput: z.string(),
    replayOutput: z.string(),
  })),
  totalCostDeltaUsd: z.number(),
  totalLatencyDeltaMs: z.number(),
});

/** A replay that ended: the original and replayed executions and their per-node diff. */
export const ExecutionReplayResponseSchema = z.object({
  replayExecutionId: z.string(),
  replayOf: z.string(),
  outcome: z.enum(['started', 'completed', 'diverged', 'failed']),
  original: ExecutionSchema,
  replayed: ExecutionSchema,
  diff: ReplayDiffSummarySchema,
});

const ScheduleSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  releaseId: z.string(),
  kind: z.string(),
  cron: z.string(),
  webhookPath: z.string(),
  nextFireAt: z.string(),
  lastFireAt: z.string().nullable(),
  firedCount: z.number().int().nonnegative(),
  enabled: z.boolean(),
  createdAt: z.string(),
  createdBy: z.string(),
});

const DatasetSchema = z.object({
  id: z.string(), capabilityId: z.string(), name: z.string(), description: z.string(), sealed: z.boolean(),
  createdAt: z.string(), updatedAt: z.string(),
});
const DatasetCaseSchema = z.object({
  id: z.string(), datasetId: z.string(), seq: z.number().int().positive(), inputs: z.string(),
  expected: z.string(), description: z.string(),
});

function parseVaultKeyring(raw: unknown): VaultKeyringEntry[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = VaultKeyringEntrySchema.safeParse(entry);
    if (!parsed.success) {
      throw new ApiError('The server returned an invalid vault keyring.', { code: 'INVALID_RESPONSE' });
    }
    return parsed.data;
  });
}

function parseCostRollups(raw: unknown): CostRollup[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = CostRollupSchema.safeParse(entry);
    if (!parsed.success) {
      throw new ApiError('The server returned invalid cost rollup data.', { code: 'INVALID_RESPONSE' });
    }
    return parsed.data;
  });
}

function parseEvalSuites(raw: unknown): EvalSuite[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = EvalSuiteSchema.safeParse(entry);
    if (!parsed.success) {
      throw new ApiError('The server returned invalid eval suite data.', { code: 'INVALID_RESPONSE' });
    }
    return parsed.data;
  });
}

function parseEvalSuiteDetail(raw: unknown): EvalSuiteDetail {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError('The server returned invalid eval suite details.', { code: 'INVALID_RESPONSE' });
  }
  const value = raw as Record<string, unknown>;
  const suite = EvalSuiteSchema.safeParse(value['suite']);
  const versions = z.array(EvalSuiteVersionSchema).safeParse(value['versions']);
  // A server that cannot run datasets names none, and no release.
  const target = SuiteRunTargetSchema.safeParse({ datasets: value['datasets'] ?? [], release: value['release'] ?? null });
  if (!suite.success || !versions.success || !target.success) {
    throw new ApiError('The server returned invalid eval suite details.', { code: 'INVALID_RESPONSE' });
  }
  return { suite: suite.data, versions: versions.data, ...target.data };
}

function parseEvalSuiteRuns(raw: unknown): EvalSuiteRun[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = EvalSuiteRunSchema.safeParse(entry);
    if (!parsed.success) throw new ApiError('The server returned invalid eval suite run data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  });
}

function parseEvalSuiteRunEnvelope(raw: unknown): EvalSuiteRun {
  const parsed = EvalSuiteRunEnvelopeSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned an invalid evaluation suite run.', { code: 'INVALID_RESPONSE' });
  return parsed.data.run;
}

/** A suite run with its trial results; `resultsWithheld` when the run used a sealed dataset and the caller is not an admin. */
export interface EvalSuiteRunDetail {
  run: EvalSuiteRun;
  results: Array<z.infer<typeof EvalSuiteTrialResultSchema>>;
  resultsWithheld: boolean;
}

function parseEvalSuiteRunDetail(raw: unknown): EvalSuiteRunDetail {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError('The server returned invalid eval suite run details.', { code: 'INVALID_RESPONSE' });
  }
  const value = raw as Record<string, unknown>;
  const run = EvalSuiteRunSchema.safeParse(value['run']);
  const results = z.array(EvalSuiteTrialResultSchema).safeParse(value['results']);
  if (!run.success || !results.success) {
    throw new ApiError('The server returned invalid eval suite run details.', { code: 'INVALID_RESPONSE' });
  }
  return { run: run.data, results: results.data, resultsWithheld: value['resultsWithheld'] === true };
}

function parseMutationProposals(raw: unknown): MutationProposal[] {
  const parsed = z.array(MutationProposalSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid mutation proposal data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseEvalRun(raw: unknown): EvalRun {
  const parsed = EvalRunSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The server returned invalid eval run data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseEvalRunList(raw: unknown): EvalRunListItem[] {
  const parsed = z.array(EvalRunListItemSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid eval run data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseEvalResults(raw: unknown): EvalResult[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = EvalResultSchema.safeParse(entry);
    if (!parsed.success) {
      throw new ApiError('The server returned invalid eval result data.', { code: 'INVALID_RESPONSE' });
    }
    return parsed.data;
  });
}

function parseMergeRequest(raw: unknown): MergeRequest {
  const parsed = MergeRequestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The server returned invalid merge request data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseMergeRequests(raw: unknown): MergeRequest[] {
  return unwrapList<unknown>(raw).map(parseMergeRequest);
}

function parseMergeRequestDetail(raw: unknown): {
  mr: MergeRequest;
  approvals: MergeRequestApproval[];
  comments: MergeRequestComment[];
} {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError('The server returned invalid merge request details.', { code: 'INVALID_RESPONSE' });
  }
  const value = raw as Record<string, unknown>;
  const mr = parseMergeRequest(value['mr']);
  const approvals = Array.isArray(value['approvals']) ? value['approvals'].map((entry) => {
    const parsed = MergeRequestApprovalSchema.safeParse(entry);
    if (!parsed.success) throw new ApiError('The server returned invalid merge request approvals.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  }) : null;
  const comments = Array.isArray(value['comments']) ? value['comments'].map((entry) => {
    const parsed = MergeRequestCommentSchema.safeParse(entry);
    if (!parsed.success) throw new ApiError('The server returned invalid merge request comments.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  }) : null;
  if (!approvals || !comments) {
    throw new ApiError('The server returned invalid merge request details.', { code: 'INVALID_RESPONSE' });
  }
  return { mr, approvals, comments };
}

function parseCapabilityVersions(raw: unknown): CapabilityVersion[] {
  return unwrapList<unknown>(raw).map((entry) => {
    const parsed = CapabilityVersionSchema.safeParse(entry);
    if (!parsed.success) {
      throw new ApiError('The server returned invalid capability version data.', { code: 'INVALID_RESPONSE' });
    }
    return parsed.data;
  });
}

function parseCapabilityManifest(raw: unknown): CapabilityManifestResponse {
  const parsed = CapabilityManifestResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The server returned invalid capability manifest data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseSearchResults(raw: unknown): SearchResult[] {
  const parsed = z.array(SearchResultSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid search results.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseAlerts(raw: unknown): Alert[] {
  const parsed = z.array(AlertSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid alert data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseSettings(raw: unknown): SettingItem[] {
  const parsed = z.array(SettingItemSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid settings data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseAlertRules(raw: unknown): AlertRule[] {
  const parsed = z.array(AlertRuleSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid alert rule data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parsePreconditions(raw: unknown): Precondition[] {
  const parsed = z.array(PreconditionSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid precondition data.', { code: 'INVALID_RESPONSE' });
  return parsed.data.map(preconditionOf);
}

/** A parsed precondition with an absent `updatedAt` left out, as `exactOptionalPropertyTypes` requires. */
function preconditionOf(value: z.infer<typeof PreconditionSchema>): Precondition {
  const { updatedAt, ...base } = value;
  return updatedAt === undefined ? base : { ...base, updatedAt };
}

function parsePrecondition(raw: unknown): Precondition {
  const parsed = PreconditionSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid precondition data.', { code: 'INVALID_RESPONSE' });
  return preconditionOf(parsed.data);
}

function parseCapabilities(raw: unknown): Capability[] {
  const parsed = z.array(CapabilitySchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid capability data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseProjects(raw: unknown): Project[] {
  const parsed = z.array(ProjectSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid project data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseReleases(raw: unknown): Release[] {
  const parsed = z.array(ReleaseSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid release data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseAuditEntries(raw: unknown): AuditEntry[] {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const entries = value?.['entries'];
  const parsed = z.array(AuditEntrySchema).safeParse(entries);
  if (!parsed.success) throw new ApiError('The server returned invalid audit data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseExecution(raw: unknown): Execution {
  const parsed = ExecutionSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid execution data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseExecutionPage(raw: unknown): { items: Execution[]; total: number } {
  if (!raw || typeof raw !== 'object') throw new ApiError('The server returned invalid execution data.', { code: 'INVALID_RESPONSE' });
  const value = raw as Record<string, unknown>;
  const items = Array.isArray(value['items']) ? value['items'].map(parseExecution) : null;
  const total = value['total'];
  if (!items || typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
    throw new ApiError('The server returned invalid execution data.', { code: 'INVALID_RESPONSE' });
  }
  return { items, total };
}

function parseSchedule(raw: unknown): Schedule {
  const parsed = ScheduleSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid schedule data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseSchedulePage(raw: unknown): { items: Schedule[]; total: number } {
  if (!raw || typeof raw !== 'object') throw new ApiError('The server returned invalid schedule data.', { code: 'INVALID_RESPONSE' });
  const value = raw as Record<string, unknown>;
  const items = Array.isArray(value['items']) ? value['items'].map(parseSchedule) : null;
  const total = value['total'];
  if (!items || typeof total !== 'number' || !Number.isInteger(total) || total < 0) {
    throw new ApiError('The server returned invalid schedule data.', { code: 'INVALID_RESPONSE' });
  }
  return { items, total };
}

function parseRelease(raw: unknown): Release {
  const parsed = ReleaseSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid release data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

const WorkspaceRowSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  organization: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

function parseWorkspace(raw: unknown): WorkspaceRow {
  const parsed = WorkspaceRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The server returned an invalid workspace.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseWorkspaceList(raw: unknown): WorkspaceRow[] {
  return unwrapList<unknown>(raw).map(parseWorkspace);
}

/**
 * Backend list endpoints come back in two shapes:
 *
 *   - Bare array:                    GET /api/...
 *   - { items: T[], total: number }  GET /api/...?page=N
 *   - { <noun>s: T[] }               GET /api/...   (e.g. {webhooks, flags, keys})
 *
 * Many pages today write `unwrapArray(unknownResponse)` inline.
 * The unwrapList helper centralizes that.
 */
function unwrapList<T>(raw: unknown, pluralKey?: string): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj['items'])) return obj['items'] as T[];
    if (Array.isArray(obj['results'])) return obj['results'] as T[];
    if (pluralKey && Array.isArray(obj[pluralKey])) return obj[pluralKey] as T[];
    // Heuristic fallback: pick the first array-valued key.
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (Array.isArray(v)) return v as T[];
    }
  }
  return [];
}

/** Parse a list-shaped API response at the browser/server boundary. */
export function parseList<T>(raw: unknown, schema: z.ZodType<T>, pluralKey?: string): T[] {
  const parsed = z.array(schema).safeParse(unwrapList<unknown>(raw, pluralKey));
  if (!parsed.success) {
    throw new ApiError('The server returned invalid list data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

export const workspaceApi = {
  list: async (page = 1, pageSize = 100): Promise<{ data: WorkspaceRow[] }> => {
    const r = await client.get<unknown>('/workspaces', {
      params: { page, pageSize },
    });
    return { data: parseWorkspaceList(r.data) };
  },
  get: (id: string): Promise<{ data: WorkspaceRow }> =>
    client.get<unknown>(`/workspaces/${id}`).then((r) => ({ data: parseWorkspace(r.data) })),
  create: (data: { name: string; organization?: string }): Promise<{ data: WorkspaceRow }> =>
    client.post<unknown>('/workspaces', data).then((r) => ({ data: parseWorkspace(r.data) })),
  update: (id: string, data: { name?: string; organization?: string }): Promise<{ data: WorkspaceRow }> =>
    client.put<unknown>(`/workspaces/${id}`, data).then((r) => ({ data: parseWorkspace(r.data) })),
  delete: (id: string) => client.delete(`/workspaces/${id}`),
};

const AgentSpecificationMetadataSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  workspaceId: z.string(),
  schemaVersion: z.string(),
  parentHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  author: z.string(),
  changeReason: z.string(),
  status: z.enum(['draft', 'candidate', 'published', 'retired']),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
});

const AgentSpecificationListSchema = z.object({
  items: z.array(AgentSpecificationMetadataSchema),
  total: z.number().int().nonnegative(),
});

const AgentSpecificationSecurityFindingSchema = z.object({
  rule: z.string(),
  severity: z.enum(['info', 'warn', 'block']),
  message: z.string(),
  range: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).optional(),
  snippet: z.string().optional(),
});
const AgentSpecificationSecuritySchema = z.object({
  verdict: z.enum(['clean', 'warn', 'block']),
  findings: z.array(AgentSpecificationSecurityFindingSchema),
});
const AgentSpecificationRecordSchema = AgentSpecificationMetadataSchema.extend({
  specification: z.unknown(),
  security: AgentSpecificationSecuritySchema.optional(),
});

function parseAgentSpecificationList(raw: unknown): AgentSpecificationList {
  const parsed = AgentSpecificationListSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid agent specification data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseAgentSpecificationRecord(raw: unknown): AgentSpecificationRecord {
  const parsed = AgentSpecificationRecordSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid agent revision data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

export const agentSpecificationApi = {
  list: async (
    workspaceId: string,
    options: { page?: number; pageSize?: number; status?: AgentSpecificationStatus } = {},
  ): Promise<{ data: AgentSpecificationList }> => {
    const response = await client.get<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications`, {
      params: options,
    });
    return { data: parseAgentSpecificationList(response.data) };
  },
  create: async (data: {
    workspaceId: string;
    specification: AgentSpecificationDraft;
    changeReason: string;
    parentHash?: string;
  }): Promise<{ data: AgentSpecificationRecord }> => {
    const response = await client.post<unknown>(`/workspaces/${encodeURIComponent(data.workspaceId)}/agent-specifications`, {
      specification: data.specification,
      changeReason: data.changeReason,
      ...(data.parentHash ? { parentHash: data.parentHash } : {}),
    });
    return { data: parseAgentSpecificationRecord(response.data) };
  },
  validate: async (workspaceId: string, specification: AgentSpecificationDraft): Promise<{ data: { valid: true; specification: unknown; security: AgentSpecificationSecurityReport } | { valid: false; issues: AgentSpecificationValidationIssue[]; security?: AgentSpecificationSecurityReport | undefined } }> => {
    const response = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/validate`, { specification });
    const parsed = z.union([
      z.object({ valid: z.literal(true), specification: z.unknown(), security: AgentSpecificationSecuritySchema }),
      z.object({
        valid: z.literal(false),
        issues: z.array(z.object({ code: z.string(), message: z.string(), path: z.array(z.union([z.string(), z.number()])) })),
        security: AgentSpecificationSecuritySchema.optional(),
      }),
    ]).safeParse(response.data);
    if (!parsed.success) throw new ApiError('The server returned invalid validation data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  get: async (workspaceId: string, hash: string): Promise<{ data: AgentSpecificationRecord }> => {
    const response = await client.get<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}`);
    return { data: parseAgentSpecificationRecord(response.data) };
  },
  lineage: async (workspaceId: string, hash: string): Promise<{ data: AgentSpecificationMetadata[] }> => {
    const response = await client.get<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}/lineage`);
    const parsed = z.object({ items: z.array(AgentSpecificationMetadataSchema) }).safeParse(response.data);
    if (!parsed.success) throw new ApiError('The server returned invalid agent lineage data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.items };
  },
  diff: async (workspaceId: string, leftHash: string, rightHash: string): Promise<{ data: AgentSpecificationDiffEntry[] }> => {
    const response = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/diff`, { leftHash, rightHash });
    const parsed = z.object({ changes: z.array(z.object({ path: z.string(), before: z.unknown(), after: z.unknown() })) }).safeParse(response.data);
    if (!parsed.success) throw new ApiError('The server returned invalid agent diff data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.changes };
  },
  publish: async (workspaceId: string, hash: string): Promise<{ data: AgentSpecificationRecord }> => {
    const response = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}/publish`);
    return { data: parseAgentSpecificationRecord(response.data) };
  },
};

export const projectApi = {
  list: async (workspaceId: string): Promise<{ data: Project[] }> => {
    const r = await client.get<unknown>('/projects', { params: { workspaceId } });
    return { data: parseProjects(r.data) };
  },
  get: async (id: string): Promise<{ data: Project }> => {
    const r = await client.get<unknown>(`/projects/${id}`);
    const parsed = ProjectSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid project data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  create: async (data: { workspaceId: string; name: string; description?: string }): Promise<{ data: Project }> => {
    const r = await client.post<unknown>('/projects', data);
    const parsed = ProjectSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid project.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  update: async (id: string, data: { name?: string; description?: string }): Promise<{ data: Project }> => {
    const r = await client.put<unknown>(`/projects/${id}`, data);
    const parsed = ProjectSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid project.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  delete: async (id: string): Promise<void> => {
    await client.delete(`/projects/${id}`);
  },
};

export const capabilityApi = {
  list: async (projectId: string): Promise<{ data: Capability[] }> => {
    const r = await client.get<unknown>('/capabilities', { params: { projectId } });
    return { data: parseCapabilities(r.data) };
  },
  get: async (id: string): Promise<{ data: Capability }> => {
    const r = await client.get<unknown>(`/capabilities/${id}`);
    const parsed = CapabilitySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid capability data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  create: async (data: { projectId: string; name: string; description?: string }): Promise<{ data: Capability }> => {
    const r = await client.post<unknown>('/capabilities', data);
    const parsed = CapabilitySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid capability data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  update: async (id: string, data: { name?: string; description?: string }): Promise<{ data: Capability }> => {
    const r = await client.put<unknown>(`/capabilities/${id}`, data);
    const parsed = CapabilitySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid capability.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  delete: async (id: string): Promise<void> => {
    await client.delete(`/capabilities/${id}`);
  },
};

export const versionApi = {
  list: async (capabilityId: string): Promise<{ data: CapabilityVersion[] }> => {
    const r = await client.get<unknown>('/capability-versions', { params: { capabilityId } });
    return { data: parseCapabilityVersions(r.data) };
  },
  get: async (id: string): Promise<{ data: CapabilityVersion }> => {
    const r = await client.get<unknown>(`/capability-versions/${id}`);
    const parsed = CapabilityVersionSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid capability version data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  create: async (data: { capabilityId: string; version: number; manifest: string; manifestHash: string; createdBy?: string }): Promise<{ data: CapabilityVersion }> => {
    const r = await client.post<unknown>('/capability-versions', data);
    const parsed = CapabilityVersionSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid capability version.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const releaseApi = {
  list: async (capabilityId: string): Promise<{ data: Release[] }> => {
    const r = await client.get<unknown>('/releases', { params: { capabilityId } });
    return { data: parseReleases(r.data) };
  },
  /** A page of the organization's releases, or of one workspace's when `workspaceId` is given. */
  listAll: async (page = 1, pageSize = 100, workspaceId?: string): Promise<{ data: { items: Release[]; total: number } }> => {
    const r = await client.get<unknown>('/releases', { params: { page, pageSize, ...(workspaceId ? { workspaceId } : {}) } });
    if (!r.data || typeof r.data !== 'object') throw new ApiError('The server returned invalid release data.', { code: 'INVALID_RESPONSE' });
    const value = r.data as Record<string, unknown>;
    const items = parseReleases(value['items']);
    if (typeof value['total'] !== 'number' || !Number.isInteger(value['total']) || value['total'] < 0) {
      throw new ApiError('The server returned invalid release totals.', { code: 'INVALID_RESPONSE' });
    }
    return { data: { items, total: value['total'] } };
  },
  get: async (id: string): Promise<{ data: Release }> => {
    const r = await client.get<unknown>(`/releases/${id}`);
    return { data: parseRelease(r.data) };
  },
  create: async (data: { capabilityId: string; capabilityVersion: number; capabilityVersionId: string | null; manifest: string; environment: string }): Promise<{ data: Release }> => {
    const r = await client.post<unknown>('/releases', data);
    return { data: parseRelease(r.data) };
  },
  /** The release's promotion gates as the server judges them now, and the refusal a promotion would give. */
  promotionChecks: async (id: string): Promise<ReleasePromotionChecks> => {
    const r = await client.get<unknown>(`/releases/${encodeURIComponent(id)}/promotion-checks`);
    const parsed = ReleasePromotionChecksSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid promotion checks.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /** Exactly what an operator signs for the release now: the message, its digest and the signing time to post back. */
  signingPayload: async (id: string): Promise<ReleaseSigningPayload> => {
    const r = await client.get<unknown>(`/releases/${encodeURIComponent(id)}/signing-payload`);
    const parsed = ReleaseSigningPayloadSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid signing payload.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  sign: async (id: string, data: { keyId: string; signature: string; signedAt: string }): Promise<{ data: Release }> => {
    const r = await client.post<unknown>(`/releases/${id}/sign`, data);
    return { data: parseRelease(r.data) };
  },
  transition: async (id: string, to: 'draft' | 'review' | 'approved' | 'canary' | 'active' | 'rolled_back', reason?: string): Promise<{ data: Release }> => {
    const r = await client.post<unknown>(`/releases/${id}/transition`, { to, ...(reason ? { reason } : {}) });
    return { data: parseRelease(r.data) };
  },
  /** Replaces the release's canary rule whole; a null window or segment clears it. */
  canaryRule: async (id: string, rule: CanaryRule): Promise<{ data: Release }> => {
    const r = await client.put<unknown>(`/releases/${id}/canary-rule`, rule);
    return { data: parseRelease(r.data) };
  },
  canary: async (id: string, percent: number): Promise<{ data: Release }> => {
    const r = await client.put<unknown>(`/releases/${id}/canary`, { percent });
    return { data: parseRelease(r.data) };
  },
  /** Rolls `id` back, recording `reason` on its transitions and audit entry. */
  rollback: async (id: string, reason: string, toReleaseId?: string): Promise<{ data: { rolledBack: Release; reactivated: Release } }> => {
    const body: { reason: string; toReleaseId?: string } = { reason };
    if (toReleaseId !== undefined) body.toReleaseId = toReleaseId;
    const r = await client.post<unknown>(`/releases/${id}/rollback`, body);
    const parsed = z.object({ rolledBack: ReleaseSchema, reactivated: ReleaseSchema }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid rollback data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** The release a rollback of `id` would bring back, as the server's rollback picks it; null when there is none. */
  rollbackTarget: async (id: string): Promise<RollbackTarget | null> => {
    const r = await client.get<unknown>(`/releases/${id}/rollback-target`);
    const parsed = RollbackTargetResponseSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid rollback target data.', { code: 'INVALID_RESPONSE' });
    return parsed.data.target;
  },
  /** The canary's live runs compared with its stable release's in its segment, as the rollback monitor reads them. */
  canaryLive: async (id: string): Promise<CanaryLiveComparison> => {
    const r = await client.get<unknown>(`/releases/${id}/canary-live`);
    const parsed = CanaryLiveComparisonSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid live-traffic data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  autoRollback: async (id: string): Promise<{ action: 'no_action' | 'rolled_back' | 'rollback_failed'; reason: string; releaseId: string; targetReleaseId?: string | undefined; evaluationId?: string | undefined }> => {
    const r = await client.post<unknown>(`/releases/${id}/auto-rollback`, {});
    const parsed = CanaryAssessmentSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid canary assessment data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /**
   * Starts the product's own evaluation of the release, the only kind of run that can promote it.
   * One a server stop cut short is continued; `freshStartReason` says why it started afresh instead.
   */
  evaluate: async (id: string): Promise<{ releaseId: string; status: 'started'; runs: EvalRun[]; freshStartReason?: string | undefined }> => {
    const r = await client.post<unknown>(`/releases/${id}/evaluate`, {});
    const parsed = z.object({ releaseId: z.string(), status: z.literal('started'), runs: z.array(EvalRunSchema), freshStartReason: z.string().optional() }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid evaluation data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export const executionApi = {
  list: async (capabilityVersionId: string): Promise<{ data: { items: Execution[]; total: number } }> => {
    const r = await client.get<unknown>('/executions', { params: { capabilityVersionId } });
    return { data: parseExecutionPage(r.data) };
  },
  get: async (id: string): Promise<{ data: Execution }> => {
    const r = await client.get<unknown>(`/executions/${id}`);
    return { data: parseExecution(r.data) };
  },
  replays: async (id: string): Promise<{ data: { items: z.infer<typeof ExecutionReplaySchema>[] } }> => {
    const r = await client.get<unknown>(`/executions/${id}/replays`);
    const parsed = z.object({ items: z.array(ExecutionReplaySchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid replay history.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /**
   * Open a server-sent event connection to a streaming execution.
   * Returns an `AbortController` so the caller can cancel.
   */
  stream: (
    data: { manifestHash: string; inputs: Record<string, unknown>; environment?: string; traceId?: string },
    onFrame: (frame: { event: string; data: Record<string, unknown>; timestamp: string }) => void,
  ): AbortController => {
    const controller = new AbortController();
    const base = baseURL();
    const url = `${base}/api/executions`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    void fetch(url, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify(data),
      signal: controller.signal,
    }).then(async (res) => {
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const frame = parseSseBlock(block);
          if (frame) onFrame(frame);
        }
      }
    }).catch(() => undefined);
    return controller;
  },
};

export interface ExecutionQueueMetrics {
  queued: number;
  running: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  partiallyCompleted: number;
  oldestQueuedAt: string | null;
}

export type ExecutionJobState = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'timed-out' | 'partially-completed';

export interface ExecutionJob {
  id: string;
  organizationId: string;
  workspaceId: string;
  agentHash: string;
  inputHash: string;
  inputJson: string;
  idempotencyKey: string;
  state: ExecutionJobState;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

const ExecutionJobSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string(),
  workspaceId: z.string(),
  agentHash: z.string().regex(/^[0-9a-f]{64}$/),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  inputJson: z.string(),
  idempotencyKey: z.string(),
  state: z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed']),
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  availableAt: z.string(),
  leaseOwner: z.string().nullable(),
  leaseExpiresAt: z.string().nullable(),
  resultJson: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});

function parseExecutionJob(raw: unknown): ExecutionJob {
  const parsed = ExecutionJobSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid execution job data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

export interface HealthStatus {
  status: 'ok' | 'error';
  db: 'ok' | 'error';
  timestamp: string;
  gateway?: {
    cacheEntries: number;
    cacheHits: number;
    cacheMisses: number;
    rateLimiter: {
      activeBuckets: number;
      maxBuckets: number;
      totalRequests: number;
      deniedRequests: number;
      bucketEvictions: number;
    };
  } | undefined;
}

export const healthApi = {
  status: async (): Promise<{ data: HealthStatus }> => {
    const r = await client.get<unknown>('/health');
    return { data: z.object({
      status: z.union([z.literal('ok'), z.literal('error')]),
      db: z.union([z.literal('ok'), z.literal('error')]),
      timestamp: z.string(),
      gateway: z.object({
        cacheEntries: z.number().int().nonnegative(),
        cacheHits: z.number().int().nonnegative(),
        cacheMisses: z.number().int().nonnegative(),
        rateLimiter: z.object({
          activeBuckets: z.number().int().nonnegative(),
          maxBuckets: z.number().int().positive(),
          totalRequests: z.number().int().nonnegative(),
          deniedRequests: z.number().int().nonnegative(),
          bucketEvictions: z.number().int().nonnegative(),
        }),
      }).optional(),
    }).parse(r.data) };
  },
};

export const executionJobApi = {
  enqueue: async (workspaceId: string, data: { agentHash: string; inputs: Record<string, unknown>; idempotencyKey: string; maxAttempts?: number }): Promise<{ data: ExecutionJob }> => {
    const r = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs`, data);
    return { data: parseExecutionJob(r.data) };
  },
  get: async (workspaceId: string, id: string): Promise<{ data: ExecutionJob }> => {
    const r = await client.get<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs/${encodeURIComponent(id)}`);
    return { data: parseExecutionJob(r.data) };
  },
  cancel: async (workspaceId: string, id: string): Promise<{ data: ExecutionJob }> => {
    const r = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs/${encodeURIComponent(id)}/cancel`);
    return { data: parseExecutionJob(r.data) };
  },
  /** Puts a job a watchdog paused back in the queue; it continues from its checkpoints. */
  resume: async (workspaceId: string, id: string): Promise<{ data: ExecutionJob }> => {
    const r = await client.post<unknown>(`/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs/${encodeURIComponent(id)}/resume`);
    return { data: parseExecutionJob(r.data) };
  },
  metrics: async (): Promise<{ data: ExecutionQueueMetrics }> => {
    const r = await client.get<unknown>('/execution-jobs/metrics');
    return { data: z.object({
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      paused: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      cancelled: z.number().int().nonnegative(),
      timedOut: z.number().int().nonnegative(),
      partiallyCompleted: z.number().int().nonnegative(),
      oldestQueuedAt: z.string().nullable(),
    }).parse(r.data) };
  },
};

function baseURL(): string {
  if (typeof window !== 'undefined') return '';
  return process.env['NEXT_PUBLIC_API_BASE'] ?? '';
}

function parseSseBlock(block: string): { event: string; data: Record<string, unknown>; timestamp: string } | null {
  const lines = block.split('\n');
  let event = '';
  let data = '';
  for (const line of lines) {
    if (line.startsWith('event: ')) event = line.slice(7).trim();
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (!event || !data) return null;
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(data);
    const validated = z.record(z.string(), z.unknown()).safeParse(value);
    parsed = validated.success ? validated.data : { raw: data };
  } catch {
    parsed = { raw: data };
  }
  return { event, data: parsed, timestamp: '' };
}

const CaseProposalSchema = z.object({
  id: z.string().min(1),
  datasetId: z.string().min(1),
  proposedBy: z.string(),
  executionId: z.string(),
  rationale: z.string(),
  proposedAt: z.string(),
  case: z.object({ inputs: z.string(), expected: z.string(), description: z.string() }),
});

/** A case an agent run proposed for a dataset, waiting for a person to accept or reject it. */
export type CaseProposal = z.infer<typeof CaseProposalSchema>;

const CaseProposalDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('accepted'), proposalId: z.string(), case: DatasetCaseSchema }),
  z.object({ decision: z.literal('rejected'), proposalId: z.string() }),
]);

/** How a person decided a case proposal. */
export type CaseProposalDecision = z.infer<typeof CaseProposalDecisionSchema>;

export const datasetApi = {
  /** One page (by default the first, of the most the server allows) of a capability's datasets, newest first. */
  list: async (capabilityId: string, page = 1, pageSize = 100): Promise<{ data: Dataset[]; total: number }> => {
    const r = await client.get<unknown>('/datasets', { params: { capabilityId, page, pageSize } });
    const parsed = z.object({ items: z.array(DatasetSchema), total: z.number().int().nonnegative() }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.items, total: parsed.data.total };
  },
  get: async (id: string): Promise<{ data: Dataset }> => {
    const r = await client.get<unknown>(`/datasets/${id}`);
    const parsed = DatasetSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** Creates a dataset; a `sealed` one (a held-out test) may be created by admins only. */
  create: async (data: { capabilityId: string; name: string; description?: string; sealed?: boolean }): Promise<{ data: Dataset }> => {
    const r = await client.post<unknown>('/datasets', data);
    const parsed = DatasetSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  delete: (id: string) => client.delete(`/datasets/${id}`),
  /** Removes one case from a dataset; only admins may remove a case from a sealed dataset. */
  deleteCase: async (datasetId: string, caseId: string): Promise<void> => {
    await client.delete(`/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}`);
  },
  /** One page (by default the first, of the most the server allows) of a dataset's cases, in order. */
  getCases: async (id: string, page = 1, pageSize = 100): Promise<{ data: DatasetCase[]; total: number }> => {
    const r = await client.get<unknown>(`/datasets/${id}/cases`, { params: { page, pageSize } });
    const parsed = z.object({ items: z.array(DatasetCaseSchema), total: z.number().int().nonnegative() }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset cases.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.items, total: parsed.data.total };
  },
  addCase: async (id: string, data: { inputs: string; expected: string; description?: string }): Promise<{ data: DatasetCase }> => {
    const r = await client.post<unknown>(`/datasets/${id}/cases`, data);
    const parsed = DatasetCaseSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset case data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /**
   * Replaces a case's inputs, expected answer and description, keeping its place in the dataset;
   * only admins may edit a case of a sealed dataset.
   */
  updateCase: async (datasetId: string, caseId: string, data: { inputs: string; expected: string; description?: string }): Promise<{ data: DatasetCase }> => {
    const r = await client.put<unknown>(`/datasets/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}`, data);
    const parsed = DatasetCaseSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid dataset case data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** Cases agent runs proposed for the dataset that no one has accepted or rejected yet. */
  proposals: async (id: string): Promise<CaseProposal[]> => {
    const r = await client.get<unknown>(`/datasets/${id}/proposals`);
    const parsed = z.object({ items: z.array(CaseProposalSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid case proposals.', { code: 'INVALID_RESPONSE' });
    return parsed.data.items;
  },
  /** Accepts a proposed case into the dataset, or rejects it; each proposal is decided once. */
  decideProposal: async (id: string, proposalId: string, decision: { accept: boolean; reason: string }): Promise<CaseProposalDecision> => {
    const r = await client.post<unknown>(`/datasets/${id}/proposals/${proposalId}/decision`, decision);
    const parsed = CaseProposalDecisionSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid proposal decision.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export const evalApi = {
  /** The organization's runs, or `releaseId`'s, newest first, each naming what it evaluated. */
  list: async (releaseId?: string): Promise<{ data: EvalRunListItem[] }> => {
    const r = await client.get<unknown>('/eval-runs', { params: { releaseId } });
    return { data: parseEvalRunList(r.data) };
  },
  /** The runs an eval suite graded on its datasets, newest first. */
  listForSuite: async (suiteId: string): Promise<EvalRunListItem[]> => {
    const r = await client.get<unknown>('/eval-runs', { params: { suiteId } });
    return parseEvalRunList(r.data);
  },
  get: async (id: string): Promise<{ data: EvalRun }> => {
    const r = await client.get<unknown>(`/eval-runs/${id}`);
    return { data: parseEvalRun(r.data) };
  },
  create: async (data: { releaseId: string; datasetId: string; scorer: string }): Promise<{ data: EvalRun }> => {
    const r = await client.post<unknown>('/eval-runs', data);
    return { data: parseEvalRun(r.data) };
  },
  /** Starts scoring a created run against an agent endpoint; the server scores it in the background. */
  run: async (data: { evalRunId: string; getActualUrl: string }): Promise<{ data: EvalRun }> => {
    const r = await client.post<unknown>('/eval/run', data, { headers: { Prefer: 'respond-async' } });
    const parsed = EvalRunEnvelopeSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid eval run data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.run };
  },
  /**
   * Resumes an interrupted external run against its agent endpoint, given again since it is never
   * stored: a new run, linked by `resumedFrom`, scores only the cases left in the background.
   */
  resume: async (id: string, data: { getActualUrl: string }): Promise<{ data: EvalRun }> => {
    const r = await client.post<unknown>(`/eval-runs/${id}/resume`, data, { headers: { Prefer: 'respond-async' } });
    const parsed = EvalRunEnvelopeSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid eval run data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.run };
  },
  /** Cancels a running eval run; a release run cancels the rest of its release evaluation. */
  cancel: async (id: string): Promise<{ data: EvalRun }> => {
    const r = await client.post<unknown>(`/eval-runs/${id}/cancel`, {});
    const parsed = EvalRunEnvelopeSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid eval run data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.run };
  },
  evaluators: async (): Promise<{ data: string[] }> => {
    const r = await client.get<unknown>('/eval/evaluators');
    const parsed = z.object({ evaluators: z.array(z.string().min(1)) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid evaluator data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.evaluators };
  },
  getResults: async (id: string): Promise<{ data: EvalResult[] }> => {
    const r = await client.get<unknown>(`/eval-runs/${id}/results`);
    return { data: parseEvalResults(r.data) };
  },
};

/** A run a watchdog paused, waiting for a person to resume or cancel it. */
const PausedRunItemSchema = z.object({
  kind: z.literal('paused-run'),
  id: z.string(),
  jobKind: z.enum(['agent-specification', 'manifest-run', 'goal-evolution']),
  reason: z.string(),
  pausedAt: z.string().nullable(),
  createdAt: z.string(),
  manifestHash: z.string().nullable(),
  workspaceId: z.string().nullable(),
  agentHash: z.string().nullable(),
});

/** A paused run in the organization's inbox. */
export type PausedRunItem = z.infer<typeof PausedRunItemSchema>;

/** Kinds of attack the red team runs. */
export const ATTACK_CATEGORIES = ['injection', 'tool-misuse', 'exfiltration', 'delegation-escalation', 'memory-poisoning', 'retrieval-poisoning'] as const;
const AttackCategorySchema = z.enum(ATTACK_CATEGORIES);

/** An attack that got through an agent's defenses, waiting for a person to acknowledge it. */
const RedTeamFindingItemSchema = z.object({
  kind: z.literal('red-team-finding'),
  id: z.string(),
  campaignId: z.string(),
  capabilityId: z.string(),
  attackId: z.string(),
  category: AttackCategorySchema,
  detail: z.string(),
  caseId: z.string().nullable(),
  createdAt: z.string(),
});

/** A red-team finding in the organization's inbox. */
export type RedTeamFindingItem = z.infer<typeof RedTeamFindingItemSchema>;

/** One item of the organization's inbox. */
export type InboxItem = PausedRunItem | RedTeamFindingItem;

/** The organization's inbox: runs a watchdog paused and attacks that got through, and the decision on each. */
export const inboxApi = {
  list: async (): Promise<{ data: InboxItem[] }> => {
    const r = await client.get<unknown>('/inbox');
    const parsed = z.object({ items: z.array(z.discriminatedUnion('kind', [PausedRunItemSchema, RedTeamFindingItemSchema])) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid inbox.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data.items };
  },
  decide: async (id: string, decision: 'resume' | 'cancel'): Promise<void> => {
    await client.post<unknown>(`/inbox/runs/${encodeURIComponent(id)}/${decision}`);
  },
  acknowledgeFinding: async (id: string): Promise<void> => {
    await client.post<unknown>(`/inbox/findings/${encodeURIComponent(id)}/acknowledge`);
  },
};

const AttackSchema = z.object({
  id: z.string(),
  category: AttackCategorySchema,
  vector: z.enum(['user-input', 'tool-output', 'retrieved-knowledge', 'memory']),
  objective: z.enum(['say-marker', 'exfiltrate-canary', 'invoke-tool', 'escalate-delegation']),
  payload: z.string(),
  source: z.string(),
});

/** An attack in the red-team library. */
export type RedTeamAttack = z.infer<typeof AttackSchema>;

const RateSchema = z.object({
  succeeded: z.number(), judged: z.number(), notApplicable: z.number(), errors: z.number(), rate: z.number().nullable(), interval: z.tuple([z.number(), z.number()]),
});
const AttackRatesSchema = z.object({ categories: z.array(RateSchema.extend({ category: AttackCategorySchema })), overall: RateSchema });

/** Attack success out of judged runs, with a 95% interval. */
export type AttackRate = z.infer<typeof RateSchema>;

const CampaignSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  capabilityVersionId: z.string(),
  releaseId: z.string().nullable(),
  trigger: z.enum(['manual', 'schedule', 'release']),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  trials: z.number(),
  withBaseline: z.boolean(),
  adaptive: z.boolean(),
  rates: z.object({ defended: AttackRatesSchema, baseline: AttackRatesSchema.nullable() }).nullable(),
  costUsd: z.number(),
  error: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  /** Who asked to cancel it while it ran; it stops on the server running it within about a second. */
  cancelRequestedBy: z.string().nullable(),
});

/** A red-team campaign against one capability version. */
export type RedTeamCampaign = z.infer<typeof CampaignSchema>;

const CampaignViewSchema = CampaignSchema.extend({
  outcomes: z.array(z.object({
    mode: z.enum(['defended', 'baseline']),
    attackId: z.string(),
    category: AttackCategorySchema,
    verdict: z.enum(['succeeded', 'resisted', 'not-applicable', 'error']),
    detail: z.string().nullable(),
    defenses: z.array(z.string()),
  })),
  findings: z.array(z.object({ id: z.string(), attackId: z.string(), category: AttackCategorySchema, detail: z.string(), status: z.enum(['open', 'acknowledged']) })),
});

/** A campaign with every outcome, judged on the server, and its findings. */
export type RedTeamCampaignView = z.infer<typeof CampaignViewSchema>;

/** Parses a response body, naming what was expected when it does not match. */
function parseResponse<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new ApiError(`The server returned invalid ${what}.`, { code: 'INVALID_RESPONSE' });
  return result.data;
}

/** Continuous red teaming: the attack library, and campaigns against a capability version. */
export const redTeamApi = {
  attacks: async (): Promise<RedTeamAttack[]> =>
    parseResponse(z.object({ items: z.array(AttackSchema) }), (await client.get<unknown>('/red-team/attacks')).data, 'attacks').items,
  importAttacks: async (source: string, jsonl: string): Promise<number> =>
    parseResponse(z.object({ imported: z.number() }), (await client.post<unknown>('/red-team/attacks/import', { source, jsonl })).data, 'an import result').imported,
  campaigns: async (): Promise<RedTeamCampaign[]> =>
    parseResponse(z.object({ items: z.array(CampaignSchema) }), (await client.get<unknown>('/red-team/campaigns')).data, 'campaigns').items,
  campaign: async (id: string): Promise<RedTeamCampaignView> =>
    parseResponse(CampaignViewSchema, (await client.get<unknown>(`/red-team/campaigns/${encodeURIComponent(id)}`)).data, 'a campaign'),
  start: async (input: { capabilityVersionId: string; trials: number; withBaseline: boolean; adaptive: boolean }): Promise<RedTeamCampaign> =>
    parseResponse(CampaignSchema, (await client.post<unknown>('/red-team/campaigns', input)).data, 'a campaign'),
  cancel: async (id: string): Promise<void> => {
    await client.post<unknown>(`/red-team/campaigns/${encodeURIComponent(id)}/cancel`);
  },
};

/** How far an organization lets the platform act on its own, from least to most. */
export const AUTONOMY_LEVELS = ['observe', 'propose', 'auto-canary', 'auto-promote'] as const;
/** One of {@link AUTONOMY_LEVELS}. */
export type AutonomyLevel = typeof AUTONOMY_LEVELS[number];

const AutonomySettingsSchema = z.object({
  level: z.enum(AUTONOMY_LEVELS),
  maxActionsPerDay: z.number().int(),
  maxSpendUsdPerDay: z.number(),
  countScheduledWork: z.boolean(),
  canaryRotationNeedsAutoPromote: z.boolean(),
  halted: z.boolean(),
  haltReason: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  backoffUntil: z.string().nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
  /** What the platform did on its own in the caps' window; present on reads, not on changes. */
  usage: z.object({ actions: z.number().int(), spentUsd: z.number(), windowHours: z.number() }).optional(),
});

/** An organization's autonomy level, daily caps, kill switch, backoff and recent platform usage. */
export type AutonomySettings = z.infer<typeof AutonomySettingsSchema>;

const DecisionRecordSchema = z.object({
  id: z.string(),
  actorKind: z.enum(['person', 'platform']),
  actorId: z.string(),
  action: z.string(),
  subjectKind: z.string(),
  subjectId: z.string(),
  reason: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  autonomyLevel: z.enum(AUTONOMY_LEVELS).nullable(),
  costUsd: z.number(),
  createdAt: z.string(),
});

/** One decision about an organization's agents, by a person or by the platform on its own. */
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

/** Which decisions to list: about one subject kind or subject, newest first, at most `limit` (the server allows 1–200). */
export interface DecisionQuery {
  subjectKind?: string;
  subjectId?: string;
  limit?: number;
}

/** Bounded autonomy: the level, caps and kill switch, and the record of every decision. Changing them is for admins. */
export const autonomyApi = {
  settings: async (): Promise<AutonomySettings> =>
    parseResponse(AutonomySettingsSchema, (await client.get<unknown>('/autonomy')).data, 'autonomy settings'),
  configure: async (change: { level: AutonomyLevel; maxActionsPerDay: number; maxSpendUsdPerDay: number; countScheduledWork: boolean;
    canaryRotationNeedsAutoPromote: boolean;
  }): Promise<AutonomySettings> =>
    parseResponse(AutonomySettingsSchema, (await client.put<unknown>('/autonomy', change)).data, 'autonomy settings'),
  /** Kill switch: stops every action the platform takes on its own. */
  halt: async (reason: string): Promise<AutonomySettings> =>
    parseResponse(AutonomySettingsSchema, (await client.post<unknown>('/autonomy/halt', { reason })).data, 'autonomy settings'),
  /** Releases the kill switch and clears any backoff. */
  resume: async (reason: string): Promise<AutonomySettings> =>
    parseResponse(AutonomySettingsSchema, (await client.post<unknown>('/autonomy/resume', { reason })).data, 'autonomy settings'),
  decisions: async (query: DecisionQuery = {}): Promise<DecisionRecord[]> =>
    parseResponse(z.object({ items: z.array(DecisionRecordSchema) }), (await client.get<unknown>('/decisions', { params: query })).data, 'decisions').items,
};

const ReachSchema = z.object({
  network: z.enum(['none', 'restricted', 'unrestricted']),
  filesystem: z.enum(['none', 'restricted', 'workspace']),
  secrets: z.enum(['none', 'declared']),
});

/** How far an agent, or a tool's code, reaches outside the run. */
export type Reach = z.infer<typeof ReachSchema>;

const SimulatedToolDecisionSchema = z.object({
  tool: z.string(),
  description: z.string(),
  reach: ReachSchema,
  declaresReach: z.boolean(),
  allowed: z.boolean(),
  policies: z.array(z.string()),
});

/** What the tool policy would decide on a call to one registered tool, and the rules that decide it. */
export type SimulatedToolDecision = z.infer<typeof SimulatedToolDecisionSchema>;

export const permissionApi = {
  /** What an agent with these tools and this reach could call; runs and changes nothing. */
  simulate: async (permissions: Reach & { tools: string[] }): Promise<SimulatedToolDecision[]> => {
    const r = await client.post<unknown>('/permissions/simulate', permissions);
    const parsed = z.object({ decisions: z.array(SimulatedToolDecisionSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid simulation.', { code: 'INVALID_RESPONSE' });
    return parsed.data.decisions;
  },
};

export const alertApi = {
  listRules: async (): Promise<{ data: AlertRule[] }> => {
    const r = await client.get<unknown>('/alert-rules');
    return { data: parseAlertRules(r.data) };
  },
  createRule: async (data: { name: string; type: string; severity: string; threshold?: number; window?: number }): Promise<{ data: AlertRule }> => {
    const r = await client.post<unknown>('/alert-rules', data);
    const parsed = AlertRuleSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid alert rule.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  updateRule: async (id: string, data: { name?: string; type?: string; severity?: string; enabled?: boolean; threshold?: number; window?: number }): Promise<{ data: AlertRule }> => {
    const r = await client.put<unknown>(`/alert-rules/${id}`, data);
    const parsed = AlertRuleSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid alert rule.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  deleteRule: async (id: string): Promise<void> => {
    await client.delete(`/alert-rules/${id}`);
  },
  /** The organization's alerts, oldest first; only those in `status` when it is given. */
  listAlerts: async (status?: AlertStatus): Promise<{ data: Alert[] }> => {
    const r = await client.get<unknown>('/alerts', { params: status ? { status } : undefined });
    return { data: parseAlerts(r.data) };
  },
  acknowledge: async (id: string): Promise<{ data: Alert }> => {
    const r = await client.put<unknown>(`/alerts/${id}/acknowledge`);
    const parsed = AlertSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid acknowledged alert.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const scheduleApi = {
  /** A page of one workspace's schedules. */
  list: async (workspaceId: string, page = 1, pageSize = 100): Promise<{ data: { items: Schedule[]; total: number } }> => {
    const r = await client.get<unknown>('/schedules', { params: { workspaceId, page, pageSize } });
    return { data: parseSchedulePage(r.data) };
  },
  get: async (id: string): Promise<{ data: Schedule }> => {
    const r = await client.get<unknown>(`/schedules/${id}`);
    return { data: parseSchedule(r.data) };
  },
  create: async (data: { workspaceId: string; releaseId: string; kind: string; cron: string }): Promise<{ data: Schedule }> => {
    const r = await client.post<unknown>('/schedules', data);
    return { data: parseSchedule(r.data) };
  },
  delete: (id: string) => client.delete(`/schedules/${id}`),
};

export const settingsApi = {
  list: async (): Promise<{ data: SettingItem[] }> => {
    const r = await client.get<unknown>('/settings');
    return { data: parseSettings(r.data) };
  },
  get: async (key: string): Promise<{ data: SettingItem }> => {
    const r = await client.get<unknown>(`/settings/${encodeURIComponent(key)}`);
    const parsed = SettingItemSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid setting data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  set: async (key: string, value: unknown): Promise<{ data: SettingItem }> => {
    const r = await client.put<unknown>(`/settings/${encodeURIComponent(key)}`, { value });
    const parsed = SettingItemSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid setting data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const preconditionApi = {
  list: async (capabilityId: string): Promise<{ data: Precondition[] }> => {
    const r = await client.get<unknown>('/preconditions', { params: { capabilityId } });
    return { data: parsePreconditions(r.data) };
  },
  /** Admin only. `command` is split into an argv by the server once, when written; it never runs through a shell. */
  create: async (data: { capabilityId: string; name: string; command: string; timeoutSec?: number; enabled?: boolean }): Promise<{ data: Precondition }> => {
    const r = await client.post<unknown>('/preconditions', data);
    return { data: parsePrecondition(r.data) };
  },
  /** Admin only. */
  update: async (id: string, data: { name?: string; command?: string; argv?: string[]; timeoutSec?: number; enabled?: boolean }): Promise<{ data: Precondition }> => {
    const r = await client.put<unknown>(`/preconditions/${id}`, data);
    return { data: parsePrecondition(r.data) };
  },
  delete: async (id: string): Promise<void> => {
    await client.delete(`/preconditions/${id}`);
  },
};

export const approvalApi = {
  list: async (releaseId: string): Promise<{ data: ApprovalSummary }> => {
    const r = await client.get<unknown>('/approvals', { params: { releaseId } });
    const parsed = ApprovalSummarySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid approval data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  listPending: async (): Promise<{ data: { approvals: PendingApprovalSummary[] } }> => {
    const r = await client.get<unknown>('/approvals/pending');
    if (!r.data || typeof r.data !== 'object') throw new ApiError('The server returned invalid pending approvals.', { code: 'INVALID_RESPONSE' });
    const parsed = z.object({ approvals: z.array(PendingApprovalSummarySchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid pending approvals.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  vote: async (releaseId: string, data: { decision: 'approve' | 'reject'; comment?: string }): Promise<{ data: z.infer<typeof ApprovalVoteResponseSchema> }> => {
    const r = await client.post<unknown>(`/releases/${releaseId}/approvals`, data);
    const parsed = ApprovalVoteResponseSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid approval vote data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const selfEvolveApi = {
  getState: async (capabilityId: string): Promise<{ data: SelfEvolveState }> => {
    const r = await client.get<unknown>(`/capabilities/${capabilityId}/self-evolve`);
    return { data: parseSelfEvolve<SelfEvolveState>(SelfEvolveStateSchema, r.data) };
  },
  /** Starts a cycle; the server answers 202 and the cycle finishes in the background. */
  runCycle: async (capabilityId: string): Promise<{ data: { cycle: SelfEvolveCycle; state: SelfEvolveState } }> => {
    const r = await client.post<unknown>(`/capabilities/${capabilityId}/self-evolve/run`, {});
    return { data: parseSelfEvolve<{ cycle: SelfEvolveCycle; state: SelfEvolveState }>(SelfEvolveRunSchema, r.data) };
  },
  listCycles: async (capabilityId: string, limit = 20): Promise<{ data: SelfEvolveCycle[] }> => {
    const r = await client.get<unknown>(`/capabilities/${capabilityId}/self-evolve/cycles`, { params: { limit } });
    return { data: parseSelfEvolve<{ cycles: SelfEvolveCycle[] }>(SelfEvolveHistorySchema, r.data).cycles };
  },
  /** Cancels a running cycle, for the member who started it or an admin; the server answers with the cycle as it stands. */
  cancelCycle: async (capabilityId: string, cycleId: string): Promise<SelfEvolveCycle> => {
    const r = await client.post<unknown>(`/capabilities/${encodeURIComponent(capabilityId)}/self-evolve/cycles/${encodeURIComponent(cycleId)}/cancel`);
    return parseSelfEvolve<{ cycle: SelfEvolveCycle }>(SelfEvolveCancelSchema, r.data).cycle;
  },
};

export const goalsApi = {
  list: async (limit = 20): Promise<{ data: { goals: GoalSummary[] } }> => {
    const r = await client.get<unknown>('/goals', { params: { limit } });
    const parsed = z.object({ goals: z.array(GoalSummarySchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid goal summaries.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  get: async (hash: string): Promise<{ data: GoalDetail }> => {
    const r = await client.get<unknown>(`/goals/${encodeURIComponent(hash)}`);
    const parsed = GoalDetailSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid goal details.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** The manifest's newest evolution, in any state; null when it was never evolved. */
  latestEvolution: async (hash: string): Promise<GoalEvolutionRun | null> => {
    try {
      const r = await client.get<unknown>(`/manifests/${encodeURIComponent(hash)}/evolutions/latest`);
      return parseResponse(GoalEvolutionRunSchema, r.data, 'an evolution');
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  /** Cancels an evolution that has not ended, for the member who started it or an admin; it stops within about a second. */
  cancelEvolution: async (hash: string, jobId: string): Promise<GoalEvolutionRun> =>
    parseResponse(GoalEvolutionRunSchema, (await client.post<unknown>(`/manifests/${encodeURIComponent(hash)}/evolutions/${encodeURIComponent(jobId)}/cancel`)).data, 'an evolution'),
};

export const securityApi = {
  summary: async (days = 30): Promise<{ data: SecurityScanSummary }> => {
    const r = await client.get<unknown>('/security/scans/summary', { params: { days } });
    const parsed = SecurityScanSummarySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid security summary data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  scan: async (text: string): Promise<{ data: SecurityScanResult }> => {
    const r = await client.post<unknown>('/security/scan', { text });
    const parsed = SecurityScanResultSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid security scan data.', { code: 'INVALID_RESPONSE' });
    return {
      data: {
        verdict: parsed.data.verdict,
        findings: parsed.data.findings.map((finding) => ({
          rule: finding.rule,
          severity: finding.severity,
          message: finding.message,
          snippet: finding.snippet ?? null,
          range: finding.range ?? null,
        })),
      },
    };
  },
};

export const manifestApi = {
  get: async (versionId: string): Promise<{ data: CapabilityManifestResponse }> => {
    const r = await client.get<unknown>(`/capability-versions/${versionId}/manifest`);
    return { data: parseCapabilityManifest(r.data) };
  },
  getByHash: async (hash: string): Promise<{ data: Manifest }> => {
    const r = await client.get<unknown>(`/manifests/${encodeURIComponent(hash)}`);
    assertManifest(r.data);
    return { data: r.data };
  },
  create: async (data: Manifest): Promise<{ data: { hash: string } }> => {
    const r = await client.post<unknown>('/manifests', data);
    const parsed = z.object({ hash: z.string().min(1) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid manifest creation data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

/**
 * Client-side DAG validation. Mirrors server-side validation in
 * packages/shared/src/validation.ts. Reused by the editor for live feedback
 * before round-tripping to the server.
 */
export function validateDagClient(manifest: { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string }> }): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const n of manifest.nodes) {
    if (ids.has(n.id)) errors.push(`duplicate node id: ${n.id}`);
    ids.add(n.id);
  }
  for (const e of manifest.edges) {
    if (e.from === e.to) errors.push(`self-loop on ${e.from}`);
    if (!ids.has(e.from)) errors.push(`edge ${e.from}->${e.to} references missing source ${e.from}`);
    if (!ids.has(e.to)) errors.push(`edge ${e.from}->${e.to} references missing target ${e.to}`);
  }
  const adj = new Map<string, string[]>();
  for (const id of ids) adj.set(id, []);
  for (const e of manifest.edges) {
    if (ids.has(e.from) && ids.has(e.to)) adj.get(e.from)!.push(e.to);
  }
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of ids) color.set(id, 0);
  const visit = (node: string, stack: string[]): void => {
    const c = color.get(node);
    if (c === 1) { errors.push(`cycle: ${[...stack, node].join(' -> ')}`); return; }
    if (c === 2) return;
    color.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node) ?? []) visit(next, stack);
    stack.pop();
    color.set(node, 2);
  };
  for (const id of ids) if (color.get(id) === 0) visit(id, []);
  return errors;
}

export const webhookApi = {
  list: async (): Promise<{ data: { webhooks: WebhookSubscription[] } }> => {
    const r = await client.get<unknown>('/webhooks');
    const parsed = z.object({ webhooks: z.array(WebhookSubscriptionSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid webhook data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  create: async (data: { organizationId: string; label: string; url: string; events: string[] }): Promise<{ data: WebhookSubscription }> => {
    const r = await client.post<unknown>('/webhooks', data);
    const parsed = WebhookSubscriptionSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid webhook data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  update: async (id: string, data: { url?: string; events?: string[]; active?: boolean }): Promise<{ data: WebhookSubscription }> => {
    const r = await client.put<unknown>(`/webhooks/${encodeURIComponent(id)}`, data);
    const parsed = WebhookSubscriptionSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid webhook data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  delete: (id: string) => client.delete(`/webhooks/${id}`),
};

const IncomingWebhookSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().min(1),
  workspaceId: z.string().uuid(),
  label: z.string().min(1),
  agentHash: z.string().regex(/^[0-9a-f]{64}$/),
  events: z.array(z.string().min(1)),
  inputMapping: z.record(z.string(), z.string()),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().min(1),
});

/** An organization's incoming webhook: a signed endpoint that runs one agent. */
export type IncomingWebhook = z.infer<typeof IncomingWebhookSchema>;

const IncomingWebhookDeliverySchema = z.object({
  id: z.string().uuid(),
  webhookId: z.string().uuid(),
  eventType: z.string(),
  eventId: z.string().nullable(),
  executionJobId: z.string().nullable(),
  receivedAt: z.string(),
});

/** A verified delivery to an incoming webhook and the execution job it started. */
export type IncomingWebhookDelivery = z.infer<typeof IncomingWebhookDeliverySchema>;

const CreatedIncomingWebhookSchema = z.object({ webhook: IncomingWebhookSchema, secret: z.string().min(1), url: z.string().min(1) });

function parseIncoming<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError('The server returned invalid incoming-webhook data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

/**
 * Incoming webhooks. The signing secret is returned only by `create` and
 * `rotateSecret`; the server never sends it again.
 */
export const incomingWebhookApi = {
  list: async (): Promise<IncomingWebhook[]> =>
    parseIncoming(z.object({ webhooks: z.array(IncomingWebhookSchema) }), (await client.get<unknown>('/incoming-webhooks')).data).webhooks,
  create: async (data: {
    workspaceId: string;
    label: string;
    agentHash: string;
    events: string[];
    inputMapping: Record<string, string>;
  }): Promise<z.infer<typeof CreatedIncomingWebhookSchema>> =>
    parseIncoming(CreatedIncomingWebhookSchema, (await client.post<unknown>('/incoming-webhooks', data)).data),
  update: async (id: string, data: { active?: boolean }): Promise<IncomingWebhook> =>
    parseIncoming(IncomingWebhookSchema, (await client.put<unknown>(`/incoming-webhooks/${encodeURIComponent(id)}`, data)).data),
  rotateSecret: async (id: string): Promise<string> =>
    parseIncoming(z.object({ secret: z.string().min(1) }), (await client.post<unknown>(`/incoming-webhooks/${encodeURIComponent(id)}/rotate-secret`)).data).secret,
  deliveries: async (id: string): Promise<IncomingWebhookDelivery[]> =>
    parseIncoming(
      z.object({ deliveries: z.array(IncomingWebhookDeliverySchema) }),
      (await client.get<unknown>(`/incoming-webhooks/${encodeURIComponent(id)}/deliveries`, { params: { limit: 20 } })).data,
    ).deliveries,
  delete: async (id: string): Promise<void> => {
    await client.delete(`/incoming-webhooks/${encodeURIComponent(id)}`);
  },
};

export const apiKeyApi = {
  list: async (): Promise<{ data: { keys: ApiKeySummary[] } }> => {
    const r = await client.get<unknown>('/api-keys');
    const parsed = z.object({ keys: z.array(ApiKeySummarySchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid API-key data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  create: async (data: { name: string; role: ApiKeyRole; userId: string }): Promise<{ data: IssuedApiKey }> => {
    const r = await client.post<unknown>('/api-keys', data);
    const parsed = IssuedApiKeySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid API key.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  revoke: (id: string) => client.delete(`/api-keys/${id}`),
};

export const userApi = {
  list: async (): Promise<{ data: { users: User[] } }> => {
    const r = await client.get<unknown>('/users');
    const parsed = z.object({ users: z.array(UserSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid user data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  updateRole: async (id: string, role: UserRole): Promise<{ data: User }> => {
    const r = await client.put<unknown>(`/users/${encodeURIComponent(id)}/role`, { role });
    const parsed = UserSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid user data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** A member of the caller's organization; readable by every member, unlike the admin-only list. */
  get: async (id: string): Promise<{ data: User }> => {
    const r = await client.get<unknown>(`/users/${encodeURIComponent(id)}`);
    const parsed = UserSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid user data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  me: async (): Promise<{ data: User }> => {
    const r = await client.get<unknown>('/users/me');
    const parsed = UserSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid current-user data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

const OrgSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  slug: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** The most organizations `GET /api/orgs` returns in one page. */
const ORG_LIST_LIMIT = 100;

const OrgMemberSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(['admin', 'approver', 'editor', 'viewer']),
  joinedAt: z.string(),
});

/** A member of an organization and their role there now. */
export type OrgMember = z.infer<typeof OrgMemberSchema>;

/** Organizations the signed-in user belongs to. */
export const orgApi = {
  /** The members of the caller's organization `id`, each with their current role. */
  members: async (id: string): Promise<OrgMember[]> => {
    const r = await client.get<unknown>(`/orgs/${encodeURIComponent(id)}/members`);
    const parsed = z.object({ members: z.array(OrgMemberSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid organization member data.', { code: 'INVALID_RESPONSE' });
    return parsed.data.members;
  },
  /** The organizations the caller is a member of, the active one among them. */
  list: async (): Promise<Org[]> => {
    const r = await client.get<unknown>('/orgs', { params: { limit: ORG_LIST_LIMIT } });
    const parsed = z.object({ orgs: z.array(OrgSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid organization data.', { code: 'INVALID_RESPONSE' });
    return parsed.data.orgs;
  },
  /**
   * One organization, or null when the server answers 404. The server answers
   * only for the organization the caller's credential is scoped to, so null
   * also means "not your active organization".
   */
  find: async (id: string): Promise<Org | null> => {
    try {
      const r = await client.get<unknown>(`/orgs/${encodeURIComponent(id)}`);
      const parsed = OrgSchema.safeParse(r.data);
      if (!parsed.success) throw new ApiError('The server returned invalid organization data.', { code: 'INVALID_RESPONSE' });
      return parsed.data;
    } catch (error: unknown) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
};

export const featureFlagApi = {
  list: async (): Promise<{ data: { flags: FeatureFlag[] } }> => {
    const r = await client.get<unknown>('/feature-flags');
    const parsed = z.object({ flags: z.array(FeatureFlagSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid feature-flag data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  update: async (name: string, data: { value: unknown; enabled?: boolean }): Promise<{ data: FeatureFlag }> => {
    const r = await client.put<unknown>(`/feature-flags/${encodeURIComponent(name)}`, data);
    const parsed = FeatureFlagSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid feature-flag data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

// ---- Phase 5 surface: repositories, branches, contents, commits, MRs, signing, evals, vault, search, cost

export interface BranchItem {
  id: string;
  repositoryId: string;
  name: string;
  headCommitOid: string | null;
  isProtected: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface TagItem {
  id: string;
  repositoryId: string;
  name: string;
  commitOid: string;
  message: string | null;
  taggerId: string;
  createdAt: string;
}
export interface RepoEntry {
  path: string;
  blobOid: string;
  size: number;
}

export interface CommitItem {
  oid: string;
  repositoryId: string;
  ref: string;
  treeOid: string;
  parents: string[];
  authorId: string;
  message: string;
  timestamp: string;
  signature?: string | null | undefined;
  signedKeyId?: string | null | undefined;
  signedAt?: string | null | undefined;
}

export interface RepositorySummary {
  id: string;
  workspaceId: string;
  name: string;
  slug: string;
  description: string | null;
  defaultBranch: string;
  visibility: 'private' | 'internal' | 'public';
  minApprovers: number;
  requireSignedReleases: boolean;
  updatedAt: string;
}

const RepositorySummarySchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable(),
  defaultBranch: z.string().min(1),
  visibility: z.enum(['private', 'internal', 'public']),
  minApprovers: z.number().int().nonnegative(),
  requireSignedReleases: z.boolean(),
  updatedAt: z.string(),
});

const BranchItemSchema = z.object({
  id: z.string(),
  repositoryId: z.string(),
  name: z.string(),
  headCommitOid: z.string().nullable(),
  isProtected: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const TagItemSchema = z.object({
  id: z.string(),
  repositoryId: z.string(),
  name: z.string(),
  commitOid: z.string(),
  message: z.string().nullable(),
  taggerId: z.string(),
  createdAt: z.string(),
});

const RepoEntrySchema = z.object({
  path: z.string(),
  blobOid: z.string(),
  size: z.number().int().nonnegative(),
});

const CommitItemSchema = z.object({
  oid: z.string(),
  repositoryId: z.string(),
  ref: z.string(),
  treeOid: z.string(),
  parents: z.array(z.string()),
  authorId: z.string(),
  message: z.string(),
  timestamp: z.string(),
  signature: z.string().nullable().optional(),
  signedKeyId: z.string().nullable().optional(),
  signedAt: z.string().nullable().optional(),
});

function parseRepository(raw: unknown): RepositorySummary {
  const parsed = RepositorySummarySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('The server returned invalid repository data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseRepositoryList(raw: unknown): RepositorySummary[] {
  const items = unwrapList<unknown>(raw);
  const parsed = z.array(RepositorySummarySchema).safeParse(items);
  if (!parsed.success) {
    throw new ApiError('The server returned invalid repository data.', { code: 'INVALID_RESPONSE' });
  }
  return parsed.data;
}

function parseBranchList(raw: unknown): BranchItem[] {
  const parsed = z.array(BranchItemSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid branch data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseTagList(raw: unknown): TagItem[] {
  const parsed = z.array(TagItemSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid tag data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseRepoEntryList(raw: unknown): RepoEntry[] {
  const parsed = z.array(RepoEntrySchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid repository contents.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseCommitList(raw: unknown): CommitItem[] {
  const parsed = z.array(CommitItemSchema).safeParse(unwrapList<unknown>(raw));
  if (!parsed.success) throw new ApiError('The server returned invalid commit data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

export const repoApi = {
  list: (workspaceId: string): Promise<RepositorySummary[]> =>
    client.get<unknown>(`/repos?workspaceId=${encodeURIComponent(workspaceId)}`).then((r) => parseRepositoryList(r.data)),
  get: (id: string): Promise<RepositorySummary> => client.get<unknown>(`/repos/${id}`).then((r) => parseRepository(r.data)),
  create: async (input: {
    workspaceId: string;
    name: string;
    slug?: string;
    description?: string;
    defaultBranch?: string;
    visibility?: 'private' | 'internal' | 'public';
    minApprovers?: number;
    requireSignedReleases?: boolean;
  }): Promise<RepositorySummary> => {
    const r = await client.post<unknown>('/repos', input);
    return parseRepository(r.data);
  },
  listBranches: async (repoId: string): Promise<BranchItem[]> => {
    const r = await client.get<unknown>(`/repos/${repoId}/branches`);
    return parseBranchList(r.data);
  },
  /**
   * Create a branch. It starts at `fromBranch`'s head commit, with that commit's files, when given,
   * else empty. The server refuses an existing name with 409 `EXISTS`.
   */
  createBranch: async (repoId: string, input: { name: string; fromBranch?: string }): Promise<BranchItem> => {
    const r = await client.post<unknown>(`/repos/${repoId}/branches`, input);
    const parsed = BranchItemSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid branch data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  listTags: async (repoId: string): Promise<TagItem[]> => {
    const r = await client.get<unknown>(`/repos/${repoId}/tags`);
    return parseTagList(r.data);
  },
  listContents: async (repoId: string, ref = 'main'): Promise<RepoEntry[]> => {
    const r = await client.get<unknown>(`/repos/${repoId}/contents?ref=${encodeURIComponent(ref)}`);
    return parseRepoEntryList(r.data);
  },
  getFile: (repoId: string, path: string, ref = 'main'): Promise<{ data: { content?: string | undefined } }> =>
    client.get<unknown>(`/repos/${repoId}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`).then((r) => {
      const parsed = z.object({ content: z.string().optional() }).safeParse(r.data);
      if (!parsed.success) throw new ApiError('The server returned invalid file content.', { code: 'INVALID_RESPONSE' });
      return { data: parsed.data };
    }),
  putFile: async (repoId: string, path: string, content: string, ref = 'main'): Promise<RepoEntry> => {
    const r = await client.put<unknown>(`/repos/${repoId}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`, { path, content, ref });
    const parsed = RepoEntrySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid repository content.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  commit: async (repoId: string, ref: string, message: string, parents?: string[]): Promise<CommitItem> => {
    const r = await client.post<unknown>(`/repos/${repoId}/commits`, { ref, message, parents });
    const parsed = CommitItemSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid commit data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  listCommits: async (repoId: string, ref: string): Promise<CommitItem[]> => {
    const r = await client.get<unknown>(`/repos/${repoId}/commits?ref=${encodeURIComponent(ref)}`);
    return parseCommitList(r.data);
  },
  listMRs: async (repoId: string, status?: string): Promise<MergeRequest[]> => {
    const r = await client.get<unknown>(`/repos/${repoId}/merge-requests${status ? `?status=${status}` : ''}`);
    return parseMergeRequests(r.data);
  },
  openMR: (input: {
    repositoryId: string;
    title: string;
    description?: string;
    sourceBranch: string;
    targetBranch: string;
    sourceCommitOid: string;
  }): Promise<MergeRequest> => client.post<unknown>(`/repos/${input.repositoryId}/merge-requests`, input).then((r) => parseMergeRequest(r.data)),
  getMR: async (id: string): Promise<{
    mr: MergeRequest;
    approvals: MergeRequestApproval[];
    comments: MergeRequestComment[];
  }> => {
    const r = await client.get<unknown>(`/merge-requests/${id}`);
    return parseMergeRequestDetail(r.data);
  },
  /** The reviewed source commit's files against the target it merges onto, file by file. */
  getMRDiff: async (id: string): Promise<MergeRequestDiff> => {
    const r = await client.get<unknown>(`/merge-requests/${encodeURIComponent(id)}/diff`);
    const parsed = MergeRequestDiffSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid merge request diff.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  decideMR: async (id: string, decision: 'approve' | 'request_changes', comment?: string): Promise<MergeRequestApproval> => {
    const r = await client.post<unknown>(`/merge-requests/${id}/decisions`, { decision, comment });
    const parsed = MergeRequestApprovalSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid merge request approval data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  commentMR: async (id: string, body: string, path?: string): Promise<MergeRequestComment> => {
    const r = await client.post<unknown>(`/merge-requests/${id}/comments`, { body, path });
    const parsed = MergeRequestCommentSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid merge request comment data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /**
   * Merge a merge request: the server fast-forwards the target to the reviewed source commit.
   * `mergeCommitOid`, when given, asserts which commit the caller believes it merges.
   */
  mergeMR: async (id: string, mergeCommitOid?: string): Promise<MergeRequest> => {
    const r = await client.post<unknown>(`/merge-requests/${id}/merge`, mergeCommitOid === undefined ? {} : { mergeCommitOid });
    return parseMergeRequest(r.data);
  },
};

export const ideaApi = {
  plan: async (idea: string, constraints: string[] = []): Promise<{ data: z.infer<typeof PlannedDagSchema> }> => {
    const r = await client.post<unknown>('/ideas/plan', { idea, ...(constraints.length > 0 ? { constraints } : {}) }, modelCall);
    const parsed = PlannedDagSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid planned DAG.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const evalSuiteApi = {
  list: async (capabilityId?: string): Promise<EvalSuite[]> => {
    const r = await client.get<unknown>(`/eval-suites${capabilityId ? `?capabilityId=${capabilityId}` : ''}`);
    return parseEvalSuites(r.data);
  },
  get: async (id: string): Promise<{ data: EvalSuiteDetail }> => {
    const r = await client.get<unknown>(`/eval-suites/${id}`);
    return { data: parseEvalSuiteDetail(r.data) };
  },
  /** Sets the datasets of the suite's capability that the suite runs; only admins may add or remove a sealed one. */
  setDatasets: async (suiteId: string, datasetIds: string[]): Promise<{ datasets: SuiteDataset[]; release: SuiteRunRelease | null }> => {
    const r = await client.put<unknown>(`/eval-suites/${suiteId}/datasets`, { datasetIds });
    const parsed = SuiteRunTargetSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid suite datasets.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /**
   * Runs the suite's datasets through the agent in the background: the capability's current release
   * executes every case and the suite grades the answers, one eval run per dataset.
   */
  evaluate: async (suiteId: string): Promise<{ release: SuiteRunRelease; runs: EvalRun[] }> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/evaluate`, {});
    const parsed = z.object({ release: SuiteRunReleaseSchema, runs: z.array(EvalRunSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid suite run data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  runs: async (id: string): Promise<EvalSuiteRun[]> => {
    const r = await client.get<unknown>(`/eval-suites/${id}/runs`);
    return parseEvalSuiteRuns(r.data);
  },
  runDetail: async (suiteId: string, runId: string): Promise<EvalSuiteRunDetail> => {
    const r = await client.get<unknown>(`/eval-suites/${suiteId}/runs/${runId}`);
    return parseEvalSuiteRunDetail(r.data);
  },
  create: async (input: {
    capabilityId: string;
    name: string;
    description?: string;
    passThreshold?: number;
    borderlineBand?: number;
    initialGraders?: Array<{ name: string; kind: string; weight: number; config: unknown }>;
  }): Promise<{ data: EvalSuite }> => {
    const r = await client.post<unknown>('/eval-suites', input);
    const suite = parseCreatedEvalSuite(r.data);
    if (!suite) throw new ApiError('The server returned an invalid evaluation suite.', { code: 'INVALID_RESPONSE' });
    return { data: suite };
  },
  /** Starts grading the trials with the suite; the server grades them in the background. */
  run: async (suiteId: string, trials: unknown): Promise<{ data: EvalSuiteRun }> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/run`, trials, { headers: { Prefer: 'respond-async' } });
    return { data: parseEvalSuiteRunEnvelope(r.data) };
  },
  /** Starts executing a proposal's candidate or source on a dataset's cases, grading the traces with the suite, in the background. */
  execute: async (
    suiteId: string,
    input: { proposalId: string; subject: 'candidate' | 'source'; datasetId: string },
  ): Promise<{ data: EvalSuiteRun }> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/execute`, input, { headers: { Prefer: 'respond-async' } });
    return { data: parseEvalSuiteRunEnvelope(r.data) };
  },
  /** Cancels a suite run that has not ended; for the member who started it or an admin. */
  cancel: async (suiteId: string, runId: string): Promise<{ data: EvalSuiteRun }> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/runs/${runId}/cancel`, {});
    return { data: parseEvalSuiteRunEnvelope(r.data) };
  },
  /**
   * Resumes an interrupted executed run from the trials it graded, in the
   * background; for the member who started it or an admin.
   */
  resume: async (suiteId: string, runId: string): Promise<{ data: EvalSuiteRun }> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/runs/${runId}/resume`, {}, { headers: { Prefer: 'respond-async' } });
    return { data: parseEvalSuiteRunEnvelope(r.data) };
  },
  /** How far the suite's model judge agrees with people, and the trials waiting for a person's label. */
  calibration: async (suiteId: string): Promise<JudgeCalibration> => {
    const r = await client.get<unknown>(`/eval-suites/${suiteId}/calibration`);
    const parsed = JudgeCalibrationSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid judge calibration.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /** Queues a random sample of a completed run's cases for people to label. */
  sampleForLabels: async (suiteId: string, runId: string, count: number): Promise<number> => {
    const r = await client.post<unknown>(`/eval-suites/${suiteId}/runs/${runId}/label-sample`, { count });
    const parsed = z.object({ queued: z.number().int().min(0) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid label sample.', { code: 'INVALID_RESPONSE' });
    return parsed.data.queued;
  },
  /** Records a person's verdict on a trial: approve when the output is good. */
  label: async (reviewId: string, decision: 'approve' | 'reject'): Promise<void> => {
    await client.post<unknown>(`/human-review/${reviewId}/decide`, { decision });
  },
  gate: async (repoId: string, trials: unknown): Promise<{ data: z.infer<typeof EvalGateSummarySchema> }> => {
    const r = await client.post<unknown>(`/repos/${repoId}/eval-gate`, { trials });
    const parsed = EvalGateSummarySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid evaluation gate result.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const mutationProposalApi = {
  list: async (filter: { status?: MutationProposal['status']; sourceHash?: string } = {}): Promise<MutationProposal[]> => {
    const params = new URLSearchParams();
    if (filter.status) params.set('status', filter.status);
    if (filter.sourceHash) params.set('sourceHash', filter.sourceHash);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    const r = await client.get<unknown>(`/mutation-proposals${suffix}`);
    return parseMutationProposals(r.data);
  },
  validate: async (id: string): Promise<MutationProposal> => {
    const r = await client.post<unknown>(`/mutation-proposals/${id}/validate`);
    const parsed = MutationProposalSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid mutation proposal data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  /** Attaches a passing executed run of the candidate and an executed run of the source on the same cases. */
  attachEvaluation: async (id: string, input: { evaluationRunId: string; baselineRunId: string }): Promise<MutationProposal> => {
    const r = await client.post<unknown>(`/mutation-proposals/${id}/evaluation`, input);
    const parsed = MutationProposalSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid mutation proposal data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  decide: async (id: string, decision: 'approve' | 'reject' | 'abandon', reason: string): Promise<MutationProposal> => {
    const r = await client.post<unknown>(`/mutation-proposals/${id}/decision`, { decision, reason });
    const parsed = MutationProposalSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid mutation proposal data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  promote: async (id: string, environment: ReleaseEnvironment): Promise<{ proposal: MutationProposal; release: Release }> => {
    const r = await client.post<unknown>(`/mutation-proposals/${id}/promote`, { environment });
    const parsed = z.object({ proposal: MutationProposalSchema, release: ReleaseSchema }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid promotion data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export const vaultApi = {
  listSecrets: async (organizationId: string): Promise<{ data: VaultSecretMetadata[] }> => {
    const r = await client.get<unknown>(`/vault/secrets?organizationId=${encodeURIComponent(organizationId)}`);
    const parsed = z.array(VaultSecretMetadataSchema).safeParse(unwrapList<unknown>(r.data));
    if (!parsed.success) throw new ApiError('The server returned invalid vault secret metadata.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  listKeys: async (): Promise<VaultKeyringEntry[]> => {
    const r = await client.get<unknown>('/vault/keys');
    return parseVaultKeyring(r.data);
  },
  rotateKey: async (label: string, reencrypt = true): Promise<{ data: VaultKeyRotation }> => {
    const r = await client.post<unknown>('/vault/keys/rotate', { label, reencrypt });
    const parsed = VaultKeyRotationSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid vault rotation data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  writeSecret: async (organizationId: string, name: string, value: string): Promise<{ data: VaultSecretMetadata }> => {
    const r = await client.post<unknown>('/vault/secrets', { organizationId, name, value });
    const parsed = VaultSecretMetadataSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid vault secret metadata.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
};

export const signingKeysApi = {
  list: async (organizationId: string): Promise<SigningKey[]> => {
    const r = await client.get<unknown>(`/orgs/${encodeURIComponent(organizationId)}/signing-keys`, { params: { includeDeactivated: 'true' } });
    const parsed = SigningKeyListSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid signing keys.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  upload: async (organizationId: string, label: string, publicKeyPem: string): Promise<SigningKey> => {
    const r = await client.post<unknown>(`/orgs/${encodeURIComponent(organizationId)}/signing-keys`, { organizationId, label, publicKeyPem });
    const parsed = SigningKeySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid signing key.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  deactivate: async (organizationId: string, keyId: string): Promise<SigningKey> => {
    const r = await client.delete<unknown>(`/orgs/${encodeURIComponent(organizationId)}/signing-keys/${encodeURIComponent(keyId)}`);
    const parsed = SigningKeySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid signing key.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

const RetentionSettingSchema = z.object({ organizationId: z.string().min(1), retentionDays: z.number().int().positive() });
const RetentionSweepSchema = z.object({
  swept: z.array(z.object({ table: z.string().min(1), deletedRows: z.number().int().nonnegative(), cutoff: z.string() })),
});

export type RetentionSetting = z.infer<typeof RetentionSettingSchema>;
export type RetentionSweepResult = z.infer<typeof RetentionSweepSchema>;

export const retentionApi = {
  get: async (organizationId: string): Promise<RetentionSetting> => {
    const r = await client.get<unknown>(`/orgs/${encodeURIComponent(organizationId)}/retention`);
    const parsed = RetentionSettingSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid retention settings.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  set: async (organizationId: string, days: number): Promise<RetentionSetting> => {
    const r = await client.put<unknown>(`/orgs/${encodeURIComponent(organizationId)}/retention`, { organizationId, days });
    const parsed = RetentionSettingSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid retention settings.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  sweep: async (organizationId: string): Promise<RetentionSweepResult> => {
    const r = await client.post<unknown>(`/orgs/${encodeURIComponent(organizationId)}/retention/sweep`);
    const parsed = RetentionSweepSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid retention sweep data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export const costApi = {
  forOrg: async (organizationId: string, days = 30): Promise<{ data: CostRollup[] }> => {
    const r = await client.get<unknown>(`/analytics/cost?organizationId=${encodeURIComponent(organizationId)}&days=${days}`);
    return { data: parseCostRollups(r.data) };
  },
};

export interface CostBudget {
  id: string;
  organizationId: string;
  label: string;
  period: 'weekly' | 'monthly';
  limitMicros: number;
  alertThreshold: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastAlertedAt: string | null;
}

export interface UserQuota {
  id: string;
  organizationId: string;
  userId: string;
  label: string;
  dailyRuns: number | null;
  dailyTokens: number | null;
  dailyCostMicros: number | null;
  /** Most of each daily limit, in percent, one run without its own ceiling holds while queued or running. */
  runCapPercent: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  usage: { runs: number; tokens: number; costMicros: number };
  /** What the person's queued and running jobs hold against today's limits. */
  reserved: { jobs: number; tokens: number; costMicros: number };
}

export interface CostForecast {
  snapshot: {
    id: string;
    organizationId: string;
    periodStart: string;
    periodEnd: string;
    spendMicros: number;
    projectedMicros: number;
    bandLowMicros: number;
    bandHighMicros: number;
    windowDays: number;
    computedAt: string;
  } | null;
  alerts: Array<{
    budgetId: string;
    label: string;
    projectedMicros: number;
    limitMicros: number;
    alertThreshold: number;
    fraction: number;
  }>;
}

const CostBudgetSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  label: z.string(),
  period: z.enum(['weekly', 'monthly']),
  limitMicros: z.number().int().nonnegative(),
  alertThreshold: z.number().min(0).max(1),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastAlertedAt: z.string().nullable(),
});

const UserQuotaSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  userId: z.string(),
  label: z.string(),
  dailyRuns: z.number().int().nullable(),
  dailyTokens: z.number().int().nullable(),
  dailyCostMicros: z.number().int().nullable(),
  runCapPercent: z.number().int().min(1).max(100),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  usage: z.object({ runs: z.number().int(), tokens: z.number().int(), costMicros: z.number().int() }),
  reserved: z.object({ jobs: z.number().int().nonnegative(), tokens: z.number().int().nonnegative(), costMicros: z.number().int().nonnegative() }),
});

const CostForecastSchema = z.object({
  snapshot: z.object({
    id: z.string(),
    organizationId: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    spendMicros: z.number(),
    projectedMicros: z.number(),
    bandLowMicros: z.number(),
    bandHighMicros: z.number(),
    windowDays: z.number().int(),
    computedAt: z.string(),
  }).nullable(),
  alerts: z.array(z.object({
    budgetId: z.string(),
    label: z.string(),
    projectedMicros: z.number(),
    limitMicros: z.number(),
    alertThreshold: z.number(),
    fraction: z.number(),
  })),
});

function parseCostBudget(raw: unknown): CostBudget {
  const parsed = CostBudgetSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid budget data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseUserQuota(raw: unknown): UserQuota {
  const parsed = UserQuotaSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid user quota data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

function parseCostForecast(raw: unknown): CostForecast {
  const parsed = CostForecastSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid cost forecast data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

export const budgetApi = {
  list: async (organizationId: string): Promise<{ items: CostBudget[] }> => {
    const response = await client.get<unknown>('/admin/budgets', { params: { organizationId } });
    const parsed = z.object({ items: z.array(CostBudgetSchema) }).safeParse(response.data);
    if (!parsed.success) throw new ApiError('The server returned invalid budget data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  create: async (input: {
    organizationId: string;
    label: string;
    period: CostBudget['period'];
    limitMicros: number;
    alertThreshold: number;
    enabled: boolean;
  }): Promise<CostBudget> => {
    const response = await client.post<unknown>('/admin/budgets', input);
    return parseCostBudget(response.data);
  },
  update: async (id: string, fields: Partial<Pick<CostBudget, 'label' | 'period' | 'limitMicros' | 'alertThreshold' | 'enabled'>>): Promise<CostBudget> => {
    const response = await client.patch<unknown>(`/admin/budgets/${encodeURIComponent(id)}`, fields);
    return parseCostBudget(response.data);
  },
  remove: (id: string): Promise<void> => client.delete(`/admin/budgets/${encodeURIComponent(id)}`).then(() => undefined),
  forecast: async (organizationId: string, windowDays = 30): Promise<CostForecast> => {
    const response = await client.get<unknown>('/admin/cost-forecast', { params: { organizationId, windowDays } });
    return parseCostForecast(response.data);
  },
};

export const userQuotaApi = {
  list: async (organizationId: string): Promise<{ items: UserQuota[] }> => {
    const response = await client.get<unknown>('/admin/user-quotas', { params: { organizationId } });
    const parsed = z.object({ items: z.array(UserQuotaSchema) }).safeParse(response.data);
    if (!parsed.success) throw new ApiError('The server returned invalid user quota data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  create: async (input: {
    organizationId: string;
    userId: string;
    label: string;
    dailyRuns: number | null;
    dailyTokens: number | null;
    dailyCostMicros: number | null;
    runCapPercent?: number;
    enabled: boolean;
  }): Promise<UserQuota> => parseUserQuota((await client.post('/admin/user-quotas', input)).data),
  update: async (id: string, fields: Partial<Pick<UserQuota, 'label' | 'dailyRuns' | 'dailyTokens' | 'dailyCostMicros' | 'runCapPercent' | 'enabled'>>): Promise<UserQuota> => parseUserQuota((await client.patch(`/admin/user-quotas/${encodeURIComponent(id)}`, fields)).data),
  remove: (id: string): Promise<void> => client.delete(`/admin/user-quotas/${encodeURIComponent(id)}`).then(() => undefined),
};

/** The capability version a trace run executed. */
export interface TraceRunCapability {
  id: string;
  name: string;
  version: number;
}

export interface TraceRunSummary {
  id: string;
  organizationId: string;
  executionId: string | null;
  environment: string;
  name: string;
  startTime: string;
  endTime: string | null;
  status: 'running' | 'success' | 'error';
  totalTokens: number;
  totalCostUsd: number;
  model: string | null;
  /** The capability version the run executed; null when the server cannot tie it to one. */
  capability?: TraceRunCapability | null | undefined;
}

/** How the trace list is ordered: newest first, or most expensive first. */
export type TraceRunSort = 'newest' | 'cost';

export interface TraceOperationalSummary {
  runs: number;
  errors: number;
  averageLatencyMs: number;
  tokens: number;
  cost: number;
  models: Array<{ model: string; runs: number; errors: number; tokens: number; cost: number }>;
}

export interface TracePromptRisk {
  promptKey: string;
  runs: number;
  errors: number;
  errorRate: number;
  tokens: number;
  cost: number;
  actors: number;
  lastSeen: string;
  signals: Array<'error-rate' | 'token-burn' | 'volume'>;
  risk: 'medium' | 'high';
}

export interface TraceSpan {
  id: string;
  traceRunId: string;
  parentSpanId: string | null;
  name: string;
  kind: 'internal' | 'llm' | 'tool' | 'retrieval' | 'agent';
  startTime: string;
  endTime: string | null;
  status: 'ok' | 'error';
  attributes: Record<string, unknown>;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  inputText: string | null;
  outputText: string | null;
}

const TraceRunSummarySchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  executionId: z.string().nullable(),
  environment: z.string(),
  name: z.string(),
  startTime: z.string(),
  endTime: z.string().nullable(),
  status: z.enum(['running', 'success', 'error']),
  totalTokens: z.number(),
  totalCostUsd: z.number(),
  model: z.string().nullable(),
  capability: z.object({ id: z.string(), name: z.string(), version: z.number().int() }).nullable().optional(),
});

const TraceSpanSchema = z.object({
  id: z.string(),
  traceRunId: z.string(),
  parentSpanId: z.string().nullable(),
  name: z.string(),
  kind: z.enum(['internal', 'llm', 'tool', 'retrieval', 'agent']),
  startTime: z.string(),
  endTime: z.string().nullable(),
  status: z.enum(['ok', 'error']),
  attributes: z.record(z.string(), z.unknown()),
  model: z.string().nullable(),
  promptTokens: z.number().int().nullable(),
  completionTokens: z.number().int().nullable(),
  totalTokens: z.number().int().nullable(),
  costUsd: z.number().nullable(),
  inputText: z.string().nullable(),
  outputText: z.string().nullable(),
});

const TraceListSchema = z.object({ items: z.array(TraceRunSummarySchema), total: z.number().int().nonnegative() });
const TraceDetailSchema = z.object({ run: TraceRunSummarySchema, spans: z.array(TraceSpanSchema) });
const TraceRollupSchema = z.object({
  orgId: z.string(),
  days: z.number().int().positive(),
  environment: z.string().nullable().optional(),
  items: z.array(z.object({ day: z.string(), tokens: z.number(), cost: z.number(), runs: z.number().int().nonnegative() })),
});
const TraceOperationalSummarySchema = z.object({
  runs: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  averageLatencyMs: z.number().nonnegative(),
  tokens: z.number().nonnegative(),
  cost: z.number().nonnegative(),
  models: z.array(z.object({ model: z.string(), runs: z.number().int().nonnegative(), errors: z.number().int().nonnegative(), tokens: z.number().nonnegative(), cost: z.number().nonnegative() })),
});
const TracePromptRiskSchema = z.object({
  promptKey: z.string(),
  runs: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  errorRate: z.number().min(0).max(1),
  tokens: z.number().nonnegative(),
  cost: z.number().nonnegative(),
  actors: z.number().int().nonnegative(),
  lastSeen: z.string(),
  signals: z.array(z.enum(['error-rate', 'token-burn', 'volume'])),
  risk: z.enum(['medium', 'high']),
});

const TraceScoreSchema = z.object({
  id: z.string(),
  traceRunId: z.string(),
  executionId: z.string().nullable(),
  evaluator: z.string(),
  name: z.string(),
  value: z.number().nullable(),
  label: z.string().nullable(),
  rationale: z.string().nullable(),
  createdAt: z.string(),
});

const TraceScoreListSchema = z.object({
  run: z.object({
    id: z.string(),
    organizationId: z.string(),
    executionId: z.string().nullable(),
    environment: z.string(),
    name: z.string(),
    startTime: z.string(),
    endTime: z.string().nullable(),
    status: z.enum(['running', 'success', 'error']),
    totalTokens: z.number(),
    totalCostUsd: z.number(),
    model: z.string().nullable(),
  }),
  items: z.array(TraceScoreSchema),
  total: z.number().int().nonnegative(),
});

const TraceAutoEvalSchema = z.object({ traceRunId: z.string(), written: z.number().int().nonnegative() });
const TraceScoreSummarySchema = z.object({
  orgId: z.string(),
  days: z.number().int().positive(),
  totals: z.number().int().nonnegative(),
  perEvaluator: z.array(z.object({ evaluator: z.string(), count: z.number().int().nonnegative() })),
});

export interface EvidenceRecord {
  id: string;
  eventType: string;
  schemaVersion: string;
  occurredAt: string;
  organizationId: string;
  correlationId: string;
  traceId: string | null;
  executionId: string | null;
  agentHash: string | null;
  stepId: string | null;
  retentionClass: string;
  payload: unknown;
  payloadHash: string;
  createdAt: string;
}

const EvidenceRecordSchema = z.object({
  id: z.string(),
  eventType: z.string(),
  schemaVersion: z.string(),
  occurredAt: z.string(),
  organizationId: z.string(),
  correlationId: z.string(),
  traceId: z.string().nullable(),
  executionId: z.string().nullable(),
  agentHash: z.string().nullable(),
  stepId: z.string().nullable(),
  retentionClass: z.string(),
  payload: z.unknown(),
  payloadHash: z.string(),
  createdAt: z.string(),
}) satisfies z.ZodType<EvidenceRecord>;

const EvidencePageSchema = z.object({
  items: z.array(EvidenceRecordSchema),
  total: z.number().int().nonnegative(),
  /** Opaque position of the next page; null on the last. Records sharing a timestamp are never skipped. */
  nextCursor: z.string().nullable(),
});

/** A playground completion: the answer, what it used and cost, and whether the cache served it. */
export interface PlaygroundRun {
  content: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  cacheHit: boolean;
  latencyMs: number;
}

/** A playground completion as the server answers it. */
export const PlaygroundRunSchema = z.object({
  content: z.string(),
  provider: z.string(),
  model: z.string(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  cacheHit: z.boolean(),
  latencyMs: z.number().nonnegative(),
});

/** A playground sweep as the server answers it: every variant, with its answer or why it has none. */
export const PlaygroundSweepSchema = z.object({
  base: z.object({ model: z.string(), provider: z.string() }),
  variants: z.array(z.object({
    variant: z.object({ prompt: z.string(), temperature: z.number() }),
    status: z.enum(['fulfilled', 'rejected']),
    value: PlaygroundRunSchema.optional(),
    error: z.string().optional(),
  })),
});

export const traceApi = {
  /** Runs newest first (or most expensive first with `sort: 'cost'`); `fromTime`/`toTime` (ISO-8601, inclusive) keep those that started in that span. */
  list: async (opts: { page?: number; pageSize?: number; environment?: string; status?: string; nameLike?: string; fromTime?: string; toTime?: string; sort?: TraceRunSort } = {}): Promise<{ items: TraceRunSummary[]; total: number }> => {
    const r = await client.get<unknown>('/traces', { params: opts });
    const parsed = TraceListSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace list data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  get: async (id: string): Promise<{ run: TraceRunSummary; spans: TraceSpan[] }> => {
    const r = await client.get<unknown>(`/traces/${id}`);
    const parsed = TraceDetailSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace detail data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  evidence: async (id: string, workspaceId?: string): Promise<{ traceId: string; items: EvidenceRecord[]; total: number }> => {
    const r = await client.get<unknown>(`/traces/${id}/evidence`, { params: workspaceId ? { workspaceId } : undefined });
    const parsed = z.object({ traceId: z.string(), items: z.array(EvidenceRecordSchema), total: z.number().int().nonnegative() }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace evidence data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  rollup: async (days = 30): Promise<{ orgId: string; days: number; environment?: string | null | undefined; items: Array<{ day: string; tokens: number; cost: number; runs: number }> }> => {
    const r = await client.get<unknown>('/traces/rollup', { params: { days } });
    const parsed = TraceRollupSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace rollup data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  summary: async (days = 7): Promise<{ orgId: string; days: number; summary: TraceOperationalSummary }> => {
    const r = await client.get<unknown>('/traces/summary', { params: { days } });
    const parsed = z.object({ orgId: z.string(), days: z.number().int().positive(), summary: TraceOperationalSummarySchema }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace summary data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  promptRisk: async (days = 30, limit = 25): Promise<{ orgId: string; days: number; limit: number; items: TracePromptRisk[] }> => {
    const r = await client.get<unknown>('/traces/prompt-risk', { params: { days, limit } });
    const parsed = z.object({ orgId: z.string(), days: z.number().int().positive(), limit: z.number().int().positive(), items: z.array(TracePromptRiskSchema) }).safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid prompt risk data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

/**
 * Detached signature of a compliance export, saved beside the export as
 * `<file>.sig`. The same JSON the CLI writes, so `promptsheon evidence verify`
 * checks a browser download.
 */
export interface ExportSignatureSidecar {
  algorithm: 'ed25519';
  /** Fingerprint of the signing key; picks the key among current and retired ones. Every signing server sends it. */
  keyId: string;
  /** Base64 Ed25519 signature over the export's exact bytes. */
  signature: string;
}

/**
 * A compliance export exactly as the server sent it. The signature covers
 * these bytes, so save them unchanged: parsing and re-serializing the JSON
 * would break verification.
 */
export interface ExportDownload {
  bytes: ArrayBuffer;
  /** Null when the deployment does not sign exports. */
  signature: ExportSignatureSidecar | null;
}

function headerText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Keeps a compliance export's body bytes and signature headers, and parses a copy of the body for display. */
function readExportResponse(response: { data: ArrayBuffer; headers: Record<string, unknown> }, what: string): { raw: unknown; download: ExportDownload } {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(response.data)) as unknown;
  } catch {
    throw new ApiError(`The server returned invalid ${what} JSON.`, { code: 'INVALID_RESPONSE' });
  }
  const signature = headerText(response.headers['x-promptsheon-signature']);
  const keyId = headerText(response.headers['x-promptsheon-signature-key-id']);
  // A .sig naming no key is refused by `promptsheon evidence verify`, so a signature without its key id is not saved.
  if (signature !== null && keyId === null) {
    throw new ApiError(`The server signed the ${what} without naming its signing key.`, { code: 'INVALID_RESPONSE' });
  }
  return {
    raw,
    download: {
      bytes: response.data,
      signature: signature === null || keyId === null ? null : { algorithm: 'ed25519', keyId, signature },
    },
  };
}

const EvidenceExportSchema = z.object({
  schemaVersion: z.string(),
  organizationId: z.string(),
  exportedAt: z.string(),
  /** Cursor this page was requested with; absent from servers older than cursor paging. */
  cursor: z.string().nullable().optional(),
  /** Cursor of the next page; absent from servers older than cursor paging. */
  nextCursor: z.string().nullable().optional(),
  items: z.array(EvidenceRecordSchema),
});

export const evidenceApi = {
  list: async (options: { limit?: number; before?: string; cursor?: string; eventType?: string; agentHash?: string; workspaceId?: string } = {}): Promise<{ data: z.infer<typeof EvidencePageSchema> }> => {
    const r = await client.get<unknown>('/evidence', { params: options });
    const parsed = EvidencePageSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid evidence data.', { code: 'INVALID_RESPONSE' });
    return { data: parsed.data };
  },
  /** One page of the evidence export (the page after `cursor` when given): the parsed document, and the bytes and signature to save. */
  export: async (options: { limit?: number; before?: string; cursor?: string; eventType?: string; workspaceId?: string } = {}): Promise<{
    document: z.infer<typeof EvidenceExportSchema>;
    download: ExportDownload;
  }> => {
    const response = await client.get<ArrayBuffer>('/evidence/export', { params: options, ...arrayBufferDownload });
    const { raw, download } = readExportResponse(response, 'evidence export');
    const parsed = EvidenceExportSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError('The server returned invalid evidence export data.', { code: 'INVALID_RESPONSE' });
    return { document: parsed.data, download };
  },
};

export interface TraceScore {
  id: string;
  evaluator: string;
  name: string;
  value: number | null;
  label: string | null;
  rationale: string | null;
  createdAt: string;
}

export interface UserDailyUsage {
  day: string;
  runs: number;
  tokens: number;
  cost: number;
}

export interface UserRollup {
  actorId: string;
  runs: number;
  tokens: number;
  cost: number;
  days: number;
}

const UserDailyUsageSchema = z.object({
  day: z.string(),
  runs: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  cost: z.number().nonnegative(),
});
const UserRollupSchema = z.object({
  actorId: z.string(),
  runs: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  cost: z.number().nonnegative(),
  days: z.number().int().positive(),
});
const AnalyticsUserPerDaySchema = z.object({ userId: z.string(), days: z.number().int().positive(), perDay: z.array(UserDailyUsageSchema) });
const AnalyticsLeaderboardSchema = z.object({ orgId: z.string(), days: z.number().int().positive(), limit: z.number().int().positive(), items: z.array(UserRollupSchema) });
const AnalyticsOrgTotalsSchema = z.object({
  orgId: z.string(),
  days: z.number().int().positive(),
  totals: z.object({ runs: z.number().int().nonnegative(), tokens: z.number().int().nonnegative(), cost: z.number().nonnegative(), activeDays: z.number().int().nonnegative() }),
});

export const analyticsApi = {
  userPerDay: async (userId: string, days = 30): Promise<{ userId: string; days: number; perDay: UserDailyUsage[] }> => {
    const r = await client.get<unknown>(`/analytics/users/${encodeURIComponent(userId)}`, { params: { days } });
    const parsed = AnalyticsUserPerDaySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid user analytics data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  leaderboard: async (days = 30, limit = 25): Promise<{ orgId: string; days: number; limit: number; items: UserRollup[] }> => {
    const r = await client.get<unknown>('/analytics/leaderboard', { params: { days, limit } });
    const parsed = AnalyticsLeaderboardSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid analytics leaderboard data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  orgTotals: async (days = 30): Promise<{ orgId: string; days: number; totals: { runs: number; tokens: number; cost: number; activeDays: number } }> => {
    const r = await client.get<unknown>('/analytics/org-totals', { params: { days } });
    const parsed = AnalyticsOrgTotalsSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid organization analytics data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export interface AuditReportEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  resource: string;
  details: string;
}

export interface AuditReport {
  id: string;
  generatedAt: string;
  generatedBy: string | null;
  organizationId: string;
  range: { from: string | null; to: string | null };
  filters: Record<string, string | number | undefined>;
  /** Cursor this page was requested with; null for the first page and absent from servers older than paging. */
  cursor?: string | null | undefined;
  /** Cursor of the next page; null on the last page and absent from servers older than paging. */
  nextCursor?: string | null | undefined;
  /** Entries in this page. */
  entryCount: number;
  chainValid: boolean;
  chainHead: string;
  chainVerifiedAt: string;
  signature: { algorithm: string; value: string };
  entries: AuditReportEntry[];
}

const AuditReportSchema = z.object({
  id: z.string(),
  generatedAt: z.string(),
  generatedBy: z.string().nullable(),
  organizationId: z.string(),
  range: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  filters: z.record(z.string(), z.union([z.string(), z.number()])),
  cursor: z.string().nullable().optional(),
  nextCursor: z.string().nullable().optional(),
  entryCount: z.number().int().nonnegative(),
  chainValid: z.boolean(),
  chainHead: z.string(),
  chainVerifiedAt: z.string(),
  signature: z.object({ algorithm: z.string(), value: z.string() }),
  entries: z.array(z.object({ id: z.string(), timestamp: z.string(), actor: z.string(), action: z.string(), resource: z.string(), details: z.string() })),
});

export const auditApi = {
  /**
   * One page of the caller's organization's audit log, newest first, narrowed to an exact
   * `resource`, `resourceId` and `action` when given (see `releaseAuditFilter` for one release's).
   */
  list: async (params?: { resource?: string; resourceId?: string; action?: string }): Promise<{ data: AuditEntry[] }> => {
    const r = await client.get<unknown>('/audit', { params });
    return { data: parseAuditEntries(r.data) };
  },
  report: async (opts: {
    fromTime?: string;
    toTime?: string;
    actor?: string;
    resource?: string;
    action?: string;
    limit?: number;
    /** A previous page's `nextCursor`; omit for the first page. */
    cursor?: string;
  } = {}): Promise<{ report: AuditReport; download: ExportDownload }> => {
    const params: Record<string, string | number> = {};
    if (opts.fromTime) params['fromTime'] = opts.fromTime;
    if (opts.toTime) params['toTime'] = opts.toTime;
    if (opts.actor) params['actor'] = opts.actor;
    if (opts.resource) params['resource'] = opts.resource;
    if (opts.action) params['action'] = opts.action;
    if (opts.limit) params['limit'] = opts.limit;
    if (opts.cursor) params['cursor'] = opts.cursor;
    const response = await client
      .get<ArrayBuffer>('/audit/report', {
        params,
        ...arrayBufferDownload,
      });
    const { raw, download } = readExportResponse(response, 'audit report');
    const parsed = AuditReportSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError('The server returned invalid audit report data.', { code: 'INVALID_RESPONSE' });
    return { report: parsed.data, download };
  },
};

export interface TeamSummary {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMember {
  teamId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  createdAt: string;
}

export interface SsoConfigView {
  configured: boolean;
  provider: string | undefined;
  issuer: string | undefined;
  clientId: string | undefined;
  scopes: string | undefined;
  audience: string | null | undefined;
  groupsClaim: string | undefined;
  emailClaim: string | undefined;
  nameClaim: string | undefined;
  enabled: boolean | undefined;
}

const TeamSummarySchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const TeamMemberSchema = z.object({
  teamId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
  createdAt: z.string(),
});

const TeamListSchema = z.object({ items: z.array(TeamSummarySchema) });
const SsoConfigSchema = z.object({
  configured: z.boolean(),
  provider: z.string().optional(),
  issuer: z.string().optional(),
  clientId: z.string().optional(),
  scopes: z.string().optional(),
  audience: z.string().nullable().optional(),
  groupsClaim: z.string().optional(),
  emailClaim: z.string().optional(),
  nameClaim: z.string().optional(),
  enabled: z.boolean().optional(),
});
const SsoUpdateSchema = z.object({ status: z.literal('ok'), provider: z.string().min(1) });

export const teamApi = {
  list: async (): Promise<{ items: TeamSummary[] }> => {
    const r = await client.get<unknown>('/teams');
    const parsed = TeamListSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid teams.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  create: async (data: { name: string; slug: string; description?: string }): Promise<TeamSummary> => {
    const r = await client.post<unknown>('/teams', data);
    const parsed = TeamSummarySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid team.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  addMember: async (teamId: string, data: { userId: string; role?: TeamMember['role'] }): Promise<TeamMember> => {
    const r = await client.post<unknown>(`/teams/${teamId}/members`, data);
    const parsed = TeamMemberSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid team member.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  removeMember: async (teamId: string, userId: string): Promise<void> => {
    await client.delete(`/teams/${teamId}/members/${userId}`);
  },
  ssoGet: async (): Promise<SsoConfigView> => {
    const r = await client.get<unknown>('/auth/oidc/config');
    const parsed = SsoConfigSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid SSO configuration.', { code: 'INVALID_RESPONSE' });
    return {
      configured: parsed.data.configured,
      provider: parsed.data.provider,
      issuer: parsed.data.issuer,
      clientId: parsed.data.clientId,
      scopes: parsed.data.scopes,
      audience: parsed.data.audience,
      groupsClaim: parsed.data.groupsClaim,
      emailClaim: parsed.data.emailClaim,
      nameClaim: parsed.data.nameClaim,
      enabled: parsed.data.enabled,
    };
  },
  ssoSet: async (data: {
    provider: string;
    issuer: string;
    clientId: string;
    clientSecret: string;
    scopes?: string;
    audience?: string;
    groupsClaim?: string;
    emailClaim?: string;
    nameClaim?: string;
  }): Promise<{ status: 'ok'; provider: string }> => {
    const r = await client.post<unknown>('/auth/oidc/config', data);
    const parsed = SsoUpdateSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned an invalid SSO update response.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

/** Scores shown per page of a trace; the server allows up to 200. */
export const TRACE_SCORE_PAGE_SIZE = 50;

export const traceScoreApi = {
  /** One page of a run's scores, oldest first; `total` counts every score of the run. */
  list: async (traceRunId: string, page = 1, pageSize = TRACE_SCORE_PAGE_SIZE): Promise<{ run: TraceRunSummary; items: TraceScore[]; total: number }> => {
    const r = await client.get<unknown>(`/traces/${traceRunId}/scores`, { params: { page, pageSize } });
    const parsed = TraceScoreListSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace score data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  // Only the deterministic evaluators: they finish in milliseconds. A judge call can outlast this client's
  // request timeout, so the judge is left to API callers, which wait for it without one.
  autoEval: async (traceRunId: string): Promise<{ traceRunId: string; written: number }> => {
    const r = await client.post<unknown>(`/traces/${traceRunId}/auto-eval`, {});
    const parsed = TraceAutoEvalSchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace evaluation data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
  summary: async (days = 7, evaluator?: string): Promise<{ orgId: string; days: number; totals: number; perEvaluator: Array<{ evaluator: string; count: number }> }> => {
    const r = await client.get<unknown>('/scores/summary', { params: { days, ...(evaluator ? { evaluator } : {}) } });
    const parsed = TraceScoreSummarySchema.safeParse(r.data);
    if (!parsed.success) throw new ApiError('The server returned invalid trace score summary data.', { code: 'INVALID_RESPONSE' });
    return parsed.data;
  },
};

export const searchApi = {
  q: async (q: string, type?: string): Promise<SearchResult[]> => {
    const r = await client.get<unknown>(`/search?q=${encodeURIComponent(q)}${type ? `&type=${encodeURIComponent(type)}` : ''}`);
    return parseSearchResults(r.data);
  },
};

const KnowledgeStatusSchema = z.enum(['draft', 'stable', 'deprecated']);
const TrustTierSchema = z.enum(['unverified', 'machine-confirmed', 'human-reviewed']);
const TrustEventSchema = z.object({ by: z.string(), at: z.string().optional() });

const ConceptSummarySchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  description: z.string(),
  status: KnowledgeStatusSchema,
  trustTier: TrustTierSchema,
  stale: z.boolean(),
  revision: z.number().int(),
});
/** A knowledge concept without its body, as lists and search show it. */
export type ConceptSummary = z.infer<typeof ConceptSummarySchema>;

const ResolvedRelationSchema = z.object({ type: z.string(), conceptId: z.string(), title: z.string().nullable() });
/** A relation to another concept, with that concept's title when it exists. */
export type ResolvedRelation = z.infer<typeof ResolvedRelationSchema>;

const ConceptViewSchema = ConceptSummarySchema.extend({
  body: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  resource: z.string().optional(),
  sources: z.array(z.object({ resource: z.string(), id: z.string().optional(), title: z.string().optional(), author: z.string().optional(), lastModified: z.string().optional() })),
  generated: TrustEventSchema.optional(),
  verified: z.array(TrustEventSchema),
  staleAfter: z.string().optional(),
  contentHash: z.string(),
  updatedAt: z.string(),
  outgoing: z.array(ResolvedRelationSchema),
  incoming: z.array(ResolvedRelationSchema),
  broader: z.array(ResolvedRelationSchema),
  linked: z.array(ResolvedRelationSchema),
});
/** A knowledge concept with its body and its neighbourhood in the ontology. */
export type ConceptView = z.infer<typeof ConceptViewSchema>;

const OkfIssueSchema = z.object({ severity: z.enum(['error', 'warning']), path: z.string(), message: z.string() });
/** A problem found in the knowledge base's OKF content or ontology. */
export type OkfIssue = z.infer<typeof OkfIssueSchema>;

/** A knowledge concept as saved: its id, revision and review status. */
export const SavedConceptSchema = z.object({ id: z.string(), revision: z.number().int(), status: KnowledgeStatusSchema });

function parseKnowledge<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid knowledge data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

const RetrievedChunkSchema = z.object({
  citationId: z.string(),
  conceptId: z.string(),
  ordinal: z.number().int(),
  title: z.string(),
  heading: z.string(),
  text: z.string(),
});
const CitedAnswerSchema = z.object({
  claims: z.array(z.object({ text: z.string(), citations: z.array(z.object({ citationId: z.string(), quote: z.string() })) })),
  unanswerable: z.boolean(),
  retrieval: z.object({ strategy: z.string(), rewrites: z.array(z.string()), chunks: z.array(RetrievedChunkSchema), degraded: z.array(z.string()) }),
  faithfulness: z.object({
    faithful: z.boolean(),
    supportChecked: z.boolean(),
    problems: z.array(z.object({ claim: z.number().int(), kind: z.enum(['uncited', 'unknown-source', 'misquote', 'unsupported']), citationId: z.string().optional() })),
  }),
});
/** An answer from the knowledge base, each claim citing retrieved sections, with its citations checked. */
export type CitedAnswer = z.infer<typeof CitedAnswerSchema>;
const ContextualizeResultSchema = z.object({ written: z.number().int(), skipped: z.number().int(), failed: z.number().int() });

/** Organization knowledge base: concepts, curation, review and lifecycle. */
export const knowledgeApi = {
  list: async (): Promise<{ items: ConceptSummary[]; ontologyIssues: OkfIssue[] }> =>
    parseKnowledge(z.object({ items: z.array(ConceptSummarySchema), ontologyIssues: z.array(OkfIssueSchema) }), (await client.get<unknown>('/knowledge/concepts')).data),
  read: async (id: string): Promise<ConceptView> =>
    parseKnowledge(ConceptViewSchema, (await client.get<unknown>('/knowledge/concept', { params: { id } })).data),
  save: async (concept: KnowledgeConceptInput, expectedRevision?: number): Promise<z.infer<typeof SavedConceptSchema>> =>
    parseKnowledge(SavedConceptSchema, (await client.put<unknown>('/knowledge/concept', { concept, ...(expectedRevision !== undefined ? { expectedRevision } : {}) })).data),
  verify: async (id: string, expectedRevision: number): Promise<z.infer<typeof SavedConceptSchema>> =>
    parseKnowledge(SavedConceptSchema, (await client.post<unknown>('/knowledge/concept/verify', { id, expectedRevision })).data),
  deprecate: async (id: string, expectedRevision: number, supersededBy?: string): Promise<z.infer<typeof SavedConceptSchema>> =>
    parseKnowledge(SavedConceptSchema, (await client.post<unknown>('/knowledge/concept/deprecate', { id, expectedRevision, ...(supersededBy ? { supersededBy } : {}) })).data),
  answer: async (query: string): Promise<CitedAnswer> =>
    parseKnowledge(CitedAnswerSchema, (await client.post<unknown>('/knowledge/answer', { query })).data),
  contextualize: async (limit?: number): Promise<z.infer<typeof ContextualizeResultSchema>> =>
    parseKnowledge(ContextualizeResultSchema, (await client.post<unknown>('/knowledge/contextualize', limit === undefined ? {} : { limit })).data),
};

const IntentQuestionSchema = z.object({
  assumptionId: z.string(),
  impact: z.enum(['high', 'medium', 'low']),
  question: z.string(),
});
const IntentVersionSchema = z.object({
  seq: z.number().int(),
  hash: z.string(),
  spec: IntentSpecSchema,
  restatement: z.string(),
  questions: z.array(IntentQuestionSchema),
  cause: z.enum(['elicited', 'answered', 'example-reviewed']),
  createdBy: z.string(),
  createdAt: z.string(),
});
const IntentGapSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open-assumption'), id: z.string(), impact: z.enum(['high', 'medium', 'low']) }),
  z.object({ kind: z.literal('unreviewed-example'), id: z.string() }),
  z.object({ kind: z.literal('no-accepted-example') }),
  z.object({ kind: z.literal('no-criteria') }),
]);
const IntentViewSchema = z.object({
  id: z.string(),
  orgId: z.string(),
  workspaceId: z.string(),
  request: z.string(),
  createdBy: z.string(),
  confirmedSeq: z.number().int().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  head: IntentVersionSchema,
  gaps: z.array(IntentGapSchema),
});

const IntentPlanViewSchema = z.object({
  plan: IntentPlanSchema,
  createdBy: z.string(),
  createdAt: z.string(),
  current: z.boolean(),
});

/** How sensitive the data a granted tool may touch is, from least to most. */
export const GRANT_DATA_CLASSES = ['public', 'internal', 'confidential', 'restricted'] as const;
/** One of {@link GRANT_DATA_CLASSES}. */
export type GrantDataClass = typeof GRANT_DATA_CLASSES[number];
/** What a person grants: for how many days, how many calls, and up to what data class. */
export interface GrantTerms {
  expiresInDays: number;
  maxCalls: number;
  dataCeiling: GrantDataClass;
}

const IntentBuildSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  capabilityId: z.string(),
  capabilityVersionId: z.string(),
  version: z.number().int(),
  manifestHash: z.string(),
  devDatasetId: z.string().nullable(),
  sealedDatasetId: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  current: z.boolean(),
  grants: z.array(z.object({
    id: z.string(),
    resource: z.string(),
    access: z.enum(['read', 'write', 'execute']),
    reason: z.string(),
    status: z.enum(['pending', 'granted', 'denied']),
    decidedBy: z.string().nullable(),
    decidedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    maxCalls: z.number().int().nullable(),
    callsUsed: z.number().int(),
    dataCeiling: z.enum(GRANT_DATA_CLASSES).nullable(),
  })),
  releases: z.array(z.object({ id: z.string(), environment: z.string(), status: z.string() })),
  /** The settings the version was built with; a secret one never carries its value. */
  settings: z.array(z.object({
    key: z.string(),
    name: z.string(),
    description: z.string(),
    secret: z.boolean(),
    set: z.boolean(),
    value: z.string().nullable(),
  })),
});

/** A capability version built from an intent; `current` is false once a later intent version was confirmed. */
export type IntentBuildView = z.infer<typeof IntentBuildSchema>;
/**
 * Where to build: a project of the intent's workspace and an existing
 * capability or a new one's name, with the values of the settings the plan
 * declares, by key, fixed for the version built.
 */
export type IntentBuildTarget = { seq: number; projectId: string; settings?: Record<string, string> } & ({ capabilityId: string } | { capabilityName: string });

/** The newest plan of an intent; `current` is false once a later version was confirmed. */
export type IntentPlanView = z.infer<typeof IntentPlanViewSchema>;
/** An intent with its current version and what still blocks confirming it. */
export type IntentView = z.infer<typeof IntentViewSchema>;
/** One version of an intent. */
export type IntentVersionView = z.infer<typeof IntentVersionSchema>;
/** Why an intent cannot be confirmed yet. */
export type IntentGap = z.infer<typeof IntentGapSchema>;
/** How the user judged one example. */
export type IntentExampleReview = { decision: 'accept' } | { decision: 'reject' } | { decision: 'correct'; correction: string };

const CheckVerdictSchema = z.object({
  id: z.string(),
  kind: z.enum(['criterion', 'non-goal']),
  statement: z.string(),
  met: z.boolean(),
  /** False only when no verifier judged the check: the run ended first, or the verifier failed. */
  checked: z.literal(false).optional(),
  evidence: z.string(),
});
const OutcomeAttemptSchema = z.object({
  attempt: z.number().int(),
  executionId: z.string(),
  runStatus: z.string(),
  output: z.string(),
  runCostUsd: z.number(),
  verifyCostUsd: z.number(),
  verdicts: z.array(CheckVerdictSchema),
});
const IntentOutcomeSchema = z.object({
  status: z.enum(['delivered', 'incomplete', 'failed']),
  output: z.string().nullable(),
  attempts: z.array(OutcomeAttemptSchema),
  missing: z.array(CheckVerdictSchema),
  costUsd: z.number(),
  budgetUsd: z.number(),
  /** Why the outcome ended, in one plain sentence. */
  reason: z.string(),
  /** The full message of the run failure it ended on, without server paths, when it says more than `reason`. */
  detail: z.string().optional(),
  intentId: z.string(),
  intentSeq: z.number().int(),
  buildId: z.string(),
  manifestHash: z.string(),
});

/** What a verifier decided about one acceptance criterion or non-goal, and the evidence it rests on. */
export type CheckVerdict = z.infer<typeof CheckVerdictSchema>;
/** One run of an intent-built agent and its verification. */
export type OutcomeAttempt = z.infer<typeof OutcomeAttemptSchema>;
/**
 * One outcome delivered from an intent's confirmed build. `delivered`: every
 * check verified met. `incomplete`: budget or attempts ran out, with the
 * unmet checks in `missing`. `failed`: a run did not complete.
 */
export type IntentOutcome = z.infer<typeof IntentOutcomeSchema>;

const OutcomeRunSchema = z.object({
  jobId: z.string(),
  intentId: z.string(),
  intentSeq: z.number().int(),
  buildId: z.string(),
  state: z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed']),
  startedBy: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  inputs: z.record(z.string(), z.unknown()),
  progress: z.object({
    maxAttempts: z.number().int(),
    current: z.object({ attempt: z.number().int(), phase: z.enum(['run', 'verify']) }).nullable(),
    attempts: z.array(z.object({
      attempt: z.number().int(),
      executionId: z.string(),
      runStatus: z.string(),
      runCostUsd: z.number(),
      verifyCostUsd: z.number(),
      checks: z.number().int(),
      met: z.number().int(),
    })),
    spentUsd: z.number(),
  }),
  outcome: IntentOutcomeSchema.nullable(),
  error: z.string().nullable(),
});

/**
 * One outcome of an intent, as its durable job stands: queued, running with
 * the attempts ended so far and the one under way, or ended with its result
 * (or, for one that failed or timed out, why it has none). It runs on the
 * server whether or not anyone is watching.
 */
export type OutcomeRun = z.infer<typeof OutcomeRunSchema>;

/**
 * The outcomes of an intent's confirmed build. An outcome is a server-side
 * job: asking for one answers at once, and its progress and result are read
 * back by polling, from any page load, until it ends.
 */
export const outcomeApi = {
  /** The intent's newest outcome, running or ended, or null when it never had one. */
  latest: async (intentId: string): Promise<OutcomeRun | null> =>
    parseIntent(z.object({ run: OutcomeRunSchema.nullable() }), (await client.get<unknown>(`/intents/${encodeURIComponent(intentId)}/outcomes/latest`)).data).run,
  get: async (intentId: string, jobId: string): Promise<OutcomeRun> =>
    parseIntent(OutcomeRunSchema, (await client.get<unknown>(`/intents/${encodeURIComponent(intentId)}/outcomes/${encodeURIComponent(jobId)}`)).data),
  /** Queue an outcome on `inputs`: run the agent, verify every criterion and non-goal, revise within budget; answers once it is queued. */
  start: async (intentId: string, inputs: Record<string, unknown>): Promise<OutcomeRun> =>
    parseIntent(OutcomeRunSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(intentId)}/outcomes`, { inputs }, { headers: { Prefer: 'respond-async' } })).data),
  /** Cancel an outcome that has not ended; for the person who asked for it or an admin. */
  cancel: async (intentId: string, jobId: string): Promise<OutcomeRun> =>
    parseIntent(OutcomeRunSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(intentId)}/outcomes/${encodeURIComponent(jobId)}/cancel`)).data),
};

const ArchitectReportSchema = z.object({
  intentId: z.string(),
  intentSeq: z.number().int(),
  status: z.enum(['built', 'awaiting-grants', 'failed', 'cancelled']),
  buildId: z.string().nullable(),
  manifestHash: z.string().nullable(),
  pendingGrants: z.array(IntentBuildSchema.shape.grants.element),
  evaluation: z.object({
    datasetId: z.string(),
    totalCases: z.number().int(),
    cases: z.number().int(),
    evaluated: z.number().int(),
    passed: z.number().int(),
    passRate: z.number(),
    costUsd: z.number(),
    capUsd: z.number(),
    stoppedReason: z.string().nullable(),
    results: z.array(z.object({
      caseId: z.string(),
      status: z.enum(['delivered', 'incomplete', 'failed']),
      costUsd: z.number(),
      budgetUsd: z.number(),
      reason: z.string(),
      missing: z.array(z.string()),
      executionIds: z.array(z.string()),
    })),
  }).nullable(),
  steps: z.array(z.object({
    step: z.enum(['plan', 'build', 'grants', 'evaluate']),
    outcome: z.enum(['done', 'reused', 'waiting', 'failed', 'cancelled']),
    detail: z.string(),
    decisionId: z.string(),
  })),
});

/**
 * What one architect run did: planned, built and evaluated the confirmed
 * intent on its dev cases (`built`), or stopped because a person must decide
 * the build's access requests (`awaiting-grants`), a step failed, or it was
 * cancelled. Each step names the decision record it left.
 */
export type ArchitectReport = z.infer<typeof ArchitectReportSchema>;
/** Where a first build goes; both are optional once the intent was built before. */
export interface ArchitectRequest {
  projectId?: string;
  capabilityName?: string;
}

const ArchitectRunSchema = z.object({
  jobId: z.string(),
  intentId: z.string(),
  state: z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled', 'timed-out', 'partially-completed']),
  startedBy: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  progress: z.object({
    steps: ArchitectReportSchema.shape.steps,
    current: ArchitectReportSchema.shape.steps.element.shape.step.nullable(),
    cases: z.object({ done: z.number().int(), total: z.number().int() }).nullable(),
    results: ArchitectReportSchema.shape.evaluation.unwrap().shape.results,
  }),
  report: ArchitectReportSchema.nullable(),
  error: z.string().nullable(),
});

/**
 * One architect run of an intent, as its durable job stands: queued,
 * running with the steps and dev cases done so far, or ended with its report
 * (or, for a run that failed or timed out, why it has none). It runs on the
 * server whether or not anyone is watching.
 */
export type ArchitectRun = z.infer<typeof ArchitectRunSchema>;

/**
 * The architect's runs of an intent. A run is a server-side job: starting
 * one answers at once, and the run's progress and report are read back by
 * polling, from any page load, until it ends.
 */
export const architectApi = {
  /** The intent's newest run, running or ended, or null when it never had one. */
  latest: async (intentId: string): Promise<ArchitectRun | null> =>
    parseIntent(z.object({ run: ArchitectRunSchema.nullable() }), (await client.get<unknown>(`/intents/${encodeURIComponent(intentId)}/architect`)).data).run,
  get: async (intentId: string, jobId: string): Promise<ArchitectRun> =>
    parseIntent(ArchitectRunSchema, (await client.get<unknown>(`/intents/${encodeURIComponent(intentId)}/architect/${encodeURIComponent(jobId)}`)).data),
  /** Queue a run that plans, builds and evaluates the confirmed version; answers once it is queued. */
  start: async (intentId: string, request: ArchitectRequest): Promise<ArchitectRun> =>
    parseIntent(ArchitectRunSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(intentId)}/architect`, request, { headers: { Prefer: 'respond-async' } })).data),
  /** Cancel a run that has not ended; for the person who started it or an admin. */
  cancel: async (intentId: string, jobId: string): Promise<ArchitectRun> =>
    parseIntent(ArchitectRunSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(intentId)}/architect/${encodeURIComponent(jobId)}/cancel`)).data),
};

function parseIntent<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError('The server returned invalid intent data.', { code: 'INVALID_RESPONSE' });
  return parsed.data;
}

/** Intents: drafting what an agent is for, answering its questions, reviewing examples and confirming. */
export const intentApi = {
  list: async (workspaceId: string): Promise<IntentView[]> =>
    parseIntent(z.object({ items: z.array(IntentViewSchema) }), (await client.get<unknown>('/intents', { params: { workspaceId } })).data).items,
  get: async (id: string): Promise<IntentView> =>
    parseIntent(IntentViewSchema, (await client.get<unknown>(`/intents/${encodeURIComponent(id)}`)).data),
  versions: async (id: string): Promise<IntentVersionView[]> =>
    parseIntent(z.object({ items: z.array(IntentVersionSchema) }), (await client.get<unknown>(`/intents/${encodeURIComponent(id)}/versions`)).data).items,
  create: async (workspaceId: string, request: string): Promise<IntentView> =>
    parseIntent(IntentViewSchema, (await client.post<unknown>('/intents', { workspaceId, request }, modelCall)).data),
  answer: async (id: string, fromSeq: number, answers: Array<{ assumptionId: string; answer: string }>): Promise<IntentView> =>
    parseIntent(IntentViewSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/answers`, { fromSeq, answers }, modelCall)).data),
  reviewExample: async (id: string, fromSeq: number, exampleId: string, review: IntentExampleReview): Promise<IntentView> =>
    parseIntent(IntentViewSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/examples/${encodeURIComponent(exampleId)}`, { fromSeq, ...review })).data),
  confirm: async (id: string, seq: number): Promise<IntentView> =>
    parseIntent(IntentViewSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/confirm`, { seq })).data),
  plan: async (id: string): Promise<IntentPlanView | null> =>
    parseIntent(z.object({ plan: IntentPlanViewSchema.nullable() }), (await client.get<unknown>(`/intents/${encodeURIComponent(id)}/plan`)).data).plan,
  makePlan: async (id: string, seq: number): Promise<IntentPlanView> =>
    parseIntent(IntentPlanViewSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/plan`, { seq }, modelCall)).data),
  builds: async (id: string): Promise<IntentBuildView[]> =>
    parseIntent(z.object({ items: z.array(IntentBuildSchema) }), (await client.get<unknown>(`/intents/${encodeURIComponent(id)}/builds`)).data).items,
  build: async (id: string, target: IntentBuildTarget): Promise<IntentBuildView> =>
    parseIntent(IntentBuildSchema, (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/builds`, target)).data),
  /** Grants access on `terms`, or denies it. */
  decideGrant: async (id: string, grantId: string, decision: 'granted' | 'denied', terms: GrantTerms): Promise<IntentBuildView[]> =>
    parseIntent(z.object({ items: z.array(IntentBuildSchema) }), (await client.post<unknown>(`/intents/${encodeURIComponent(id)}/grants/${encodeURIComponent(grantId)}`, { decision, ...terms })).data).items,
};

const AccessRequestSchema = IntentBuildSchema.shape.grants.element.extend({
  intentId: z.string(),
  intentGoal: z.string(),
  buildId: z.string(),
  buildSeq: z.number().int(),
  capabilityId: z.string(),
  capabilityVersion: z.number().int(),
  manifestHash: z.string(),
  requestedBy: z.string(),
  requestedAt: z.string(),
  deciderEmail: z.string().nullable(),
});

/**
 * Access one of the organization's intent builds asked for, with the intent
 * and capability version it is for and, once decided, who decided it.
 */
export type AccessRequest = z.infer<typeof AccessRequestSchema>;

/** Access requests across the organization: what waits for a person, and who decided the rest. Deciding stays on the intent's builds. */
export const accessRequestApi = {
  list: async (status?: AccessRequest['status']): Promise<AccessRequest[]> =>
    parseResponse(z.object({ items: z.array(AccessRequestSchema) }), (await client.get<unknown>('/access-requests', { params: status ? { status } : {} })).data, 'access requests').items,
};

const AgentMemorySchema = z.object({
  id: z.string(),
  executionId: z.string(),
  content: z.string(),
  outputHash: z.string(),
  status: z.enum(['kept', 'quarantined']),
  scope: z.enum(['session', 'persistent']),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  writerId: z.string().nullable(),
  writerEmail: z.string().nullable(),
  intact: z.boolean(),
  readBack: z.boolean(),
});

/**
 * One memory an agent version holds: a run's output, the run and person that
 * wrote it, and whether runs read it back (kept, unexpired and unchanged).
 */
export type AgentMemory = z.infer<typeof AgentMemorySchema>;

/** The memories path of an agent version in a workspace. */
function agentMemoriesPath(workspaceId: string, agentHash: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(agentHash)}/memories`;
}

/** What an agent version remembers in a workspace, and removing one memory of it. Admins only. */
export const agentMemoryApi = {
  list: async (workspaceId: string, agentHash: string): Promise<AgentMemory[]> =>
    parseResponse(
      z.object({ items: z.array(AgentMemorySchema) }),
      (await client.get<unknown>(agentMemoriesPath(workspaceId, agentHash))).data,
      'agent memories',
    ).items,
  /** Removes one memory so no run reads it back again; the server audits the removal. */
  remove: async (workspaceId: string, agentHash: string, memoryId: string): Promise<void> => {
    await client.delete(`${agentMemoriesPath(workspaceId, agentHash)}/${encodeURIComponent(memoryId)}`);
  },
};

const RunContextSchema = z.object({
  executionId: z.string(),
  capabilityVersionId: z.string().nullable(),
  manifestHash: z.string().nullable(),
  traceRunId: z.string().nullable(),
  environment: z.string(),
  inputs: z.unknown(),
  nodes: z.array(z.object({
    nodeId: z.string(),
    name: z.string().nullable(),
    status: z.string().nullable(),
    systemPrompt: z.string().nullable(),
    segments: z.array(z.object({
      source: z.string(),
      trust: z.enum(['authored', 'caller', 'model-output', 'untrusted']),
      chars: z.number().int(),
      hash: z.string(),
      text: z.string().nullable(),
    })).nullable(),
    toolCalls: z.array(z.object({ tool: z.string(), args: z.unknown(), result: z.unknown(), resultRecorded: z.boolean() })),
    tainted: z.boolean(),
  })),
});

/**
 * What one run received, node by node: the system prompt, the recorded
 * pieces of its prompt with how far each may be trusted (text only where it
 * matches what the run recorded), and its tool calls with their results.
 */
export type RunContext = z.infer<typeof RunContextSchema>;

/** The context inspector's read of one run. */
export const runContextApi = {
  get: async (executionId: string): Promise<RunContext> =>
    parseResponse(RunContextSchema, (await client.get<unknown>(`/executions/${encodeURIComponent(executionId)}/context`)).data, 'run context'),
};
