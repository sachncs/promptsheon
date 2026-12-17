import type {
  Repository,
  RepositoryCreateInput,
  EvalSuite,
  EvalSuiteVersion,
  EvalSuiteRunInput,
  EvalRun,
  SuiteDataset,
  SuiteRunRelease,
  SigningKey,
  AgentSpecification,
} from '@promptsheon/shared';
import { databaseBusyRetryDelayMs, waitForRetry } from '@promptsheon/shared/http-retry';

/** A stored agent specification as returned by the API. */
export interface AgentSpecificationRecord {
  hash: string;
  workspaceId: string;
  schemaVersion: string;
  parentHash: string | null;
  author: string;
  changeReason: string;
  status: 'draft' | 'candidate' | 'published' | 'retired';
  createdAt: string;
  publishedAt: string | null;
  specification: AgentSpecification;
}

/** Lifecycle status of a specification, such as draft or published. */
export type AgentSpecificationStatus = AgentSpecificationRecord['status'];

/** A specification record without its body. */
export type AgentSpecificationMetadata = Omit<AgentSpecificationRecord, 'specification'>;

/** One changed path between two specifications. */
export interface AgentSpecificationDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
}

/** Lifecycle state of a durable execution job. */
export type ExecutionJobState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed-out' | 'partially-completed';

/** A durable execution job as returned by the API. */
export interface ExecutionJob {
  id: string;
  organizationId: string;
  workspaceId: string;
  agentHash: string;
  inputHash: string;
  idempotencyKey: string;
  state: ExecutionJobState;
  attempts: number;
  maxAttempts: number;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/** Job counts per state and the age of the oldest queued job. */
export interface ExecutionQueueMetrics {
  queued: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  partiallyCompleted: number;
  oldestQueuedAt: string | null;
}

/** Evidence event types emitted by execution and policy subsystems. */
export type EvidenceEventType =
  | 'execution.started'
  | 'execution.completed'
  | 'execution.failed'
  | 'execution.cancelled'
  | 'model.called'
  | 'tool.called'
  | 'guardrail.decided'
  | 'permission.decided'
  | 'resource.consumed'
  | 'error.observed';

/** Redacted, append-only evidence captured for an execution. */
export interface EvidenceRecord {
  id: string;
  eventType: EvidenceEventType;
  schemaVersion: string;
  occurredAt: string;
  organizationId: string;
  workspaceId: string | null;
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

/**
 * Typed fetch wrapper over the public REST API.
 *
 * Auth is via an organization-scoped API key sent as a Bearer token.
 */
export interface SdkOptions {
  baseUrl?: string;
  apiKey?: string;
}

interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** The server answers a repeat of this request with the first one's result, such as a POST with an idempotency key. */
  idempotent?: boolean;
}

/** The response body parsed as JSON, or the raw text when it is not JSON. */
function parseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * Typed HTTP client for the Promptsheon API. Keep the API key on the server; never construct it in
 * browser code.
 *
 * A request the server refuses with 503 `DATABASE_BUSY`, because another process briefly held the
 * database lock, is sent again after the `Retry-After` the server gave, a bounded number of times,
 * when sending it again cannot do anything twice: GET, PUT and DELETE, a POST the server
 * deduplicates by idempotency key, or any request the server says it kept nothing of. See
 * `databaseBusyRetryDelayMs` in `@promptsheon/shared/http-retry`.
 */
export class PromptsheonClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;

  constructor(opts: SdkOptions = {}) {
    this.baseUrl = opts.baseUrl ?? 'http://127.0.0.1:8080';
    this.apiKey = opts.apiKey;
  }

  private async call<T>({ method, path, body, idempotent }: RequestOptions): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) headers['authorization'] = `Bearer ${this.apiKey}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    for (let retries = 0; ; retries++) {
      const res = await fetch(`${this.baseUrl}/api${path}`, init);
      if (res.ok) return (await res.json()) as T;
      const text = await res.text().catch(() => '');
      const delayMs = databaseBusyRetryDelayMs({
        method,
        status: res.status,
        body: parseBody(text),
        retryAfter: res.headers.get('retry-after'),
        ...(idempotent === true ? { idempotent } : {}),
      }, retries);
      if (delayMs === null) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
      await waitForRetry(delayMs);
    }
  }

  // ---- Repositories
  listRepos(workspaceId: string): Promise<Repository[]> {
    return this.call({ method: 'GET', path: `/repos?workspaceId=${workspaceId}` });
  }

  createRepo(input: RepositoryCreateInput): Promise<Repository> {
    return this.call({ method: 'POST', path: '/repos', body: input });
  }

  // ---- Branches / contents / commits
  listBranches(repoId: string): Promise<unknown[]> {
    return this.call({ method: 'GET', path: `/repos/${repoId}/branches` });
  }

  putFile(repoId: string, path: string, content: string, ref = 'main'): Promise<unknown> {
    return this.call({
      method: 'PUT',
      path: `/repos/${repoId}/contents/${path}?ref=${ref}`,
      body: { path, content, ref },
    });
  }

  commit(repoId: string, ref: string, message: string, parents?: string[]): Promise<unknown> {
    return this.call({
      method: 'POST',
      path: `/repos/${repoId}/commits`,
      body: { ref, message, parents },
    });
  }

  // ---- Merge requests
  openMergeRequest(input: {
    repositoryId: string;
    title: string;
    description?: string;
    sourceBranch: string;
    targetBranch: string;
    sourceCommitOid: string;
  }): Promise<unknown> {
    return this.call({ method: 'POST', path: `/repos/${input.repositoryId}/merge-requests`, body: input });
  }

  decideMergeRequest(id: string, decision: 'approve' | 'request_changes', comment?: string): Promise<unknown> {
    return this.call({ method: 'POST', path: `/merge-requests/${id}/decisions`, body: { decision, comment } });
  }

  // ---- Signing
  uploadSigningKey(organizationId: string, label: string, publicKeyPem: string): Promise<SigningKey> {
    return this.call({
      method: 'POST',
      path: `/orgs/${organizationId}/signing-keys`,
      body: { organizationId, label, publicKeyPem },
    });
  }

  /**
   * Attach a detached ed25519 signature to a commit. `signature` must sign
   * sha256(oid | commit.ref | commit.authorId | signedAt) joined by U+001F, with the
   * same `signedAt` passed here, so the server can re-derive and verify it later.
   */
  signCommit(oid: string, keyId: string, signature: string, signedAt: string): Promise<unknown> {
    return this.call({
      method: 'POST',
      path: `/commits/${oid}/sign`,
      body: { keyId, signature, signedAt },
    });
  }

  verifyCommit(oid: string): Promise<{ valid: boolean; reason?: string | null }> {
    return this.call({ method: 'GET', path: `/commits/${oid}/verify` });
  }

  // ---- Eval suites
  listSuites(capabilityId?: string): Promise<EvalSuite[]> {
    const q = capabilityId ? `?capabilityId=${capabilityId}` : '';
    return this.call({ method: 'GET', path: `/eval-suites${q}` });
  }

  createSuite(input: {
    capabilityId: string;
    name: string;
    description?: string;
    passThreshold?: number;
    borderlineBand?: number;
    initialGraders?: Array<{ name: string; kind: string; weight: number; config: unknown }>;
  }): Promise<{ suite: EvalSuite; version: EvalSuiteVersion }> {
    return this.call({ method: 'POST', path: '/eval-suites', body: input });
  }

  runSuite(suiteId: string, input: Partial<EvalSuiteRunInput> & {
    trials: Array<{
      caseId: string; output: string; transcript?: string; finalState?: Record<string, unknown>;
      toolCalls?: Array<{ tool: string; args: Record<string, unknown>; result?: unknown }>;
      referenceTranscript?: string;
    }>;
  }): Promise<unknown> {
    return this.call({ method: 'POST', path: `/eval-suites/${suiteId}/run`, body: input });
  }

  /**
   * Set the datasets of the suite's capability that the suite runs, in order;
   * an empty list leaves it grading only pasted outputs.
   */
  setSuiteDatasets(suiteId: string, datasetIds: string[]): Promise<{ datasets: SuiteDataset[]; release: SuiteRunRelease | null }> {
    return this.call({ method: 'PUT', path: `/eval-suites/${suiteId}/datasets`, body: { datasetIds } });
  }

  /**
   * Run the suite's datasets through the agent, in the background: the
   * capability's current release (or `releaseId`) executes every case and
   * the suite grades the answers. Each dataset's run is an eval run, read
   * and cancelled under `/eval-runs`.
   */
  runSuiteDatasets(suiteId: string, releaseId?: string): Promise<{ suiteId: string; release: SuiteRunRelease; runs: EvalRun[] }> {
    return this.call({ method: 'POST', path: `/eval-suites/${suiteId}/evaluate`, body: releaseId === undefined ? {} : { releaseId } });
  }

  evalGate(repoId: string, trials: Array<{ caseId: string; output: string; finalState?: Record<string, unknown> }>): Promise<unknown> {
    return this.call({ method: 'POST', path: `/repos/${repoId}/eval-gate`, body: { trials } });
  }

  validateAgentSpecification(workspaceId: string, specification: unknown): Promise<{ valid: boolean; specification?: AgentSpecification; issues?: unknown[] }> {
    return this.call({ method: 'POST', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/validate`, body: { specification } });
  }

  createAgentSpecification(input: { workspaceId: string; specification: AgentSpecification; changeReason: string; parentHash?: string | null }): Promise<AgentSpecificationRecord> {
    return this.call({
      method: 'POST',
      path: `/workspaces/${encodeURIComponent(input.workspaceId)}/agent-specifications`,
      body: { specification: input.specification, changeReason: input.changeReason, ...(input.parentHash === undefined ? {} : { parentHash: input.parentHash }) },
    });
  }

  listAgentSpecifications(workspaceId: string, options: { page?: number; pageSize?: number; status?: AgentSpecificationStatus } = {}): Promise<{ items: AgentSpecificationMetadata[]; total: number }> {
    const params = new URLSearchParams();
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    if (options.status !== undefined) params.set('status', options.status);
    const query = params.toString();
    return this.call({ method: 'GET', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications${query ? `?${query}` : ''}` });
  }

  getAgentSpecification(workspaceId: string, hash: string): Promise<AgentSpecificationRecord> {
    return this.call({ method: 'GET', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}` });
  }

  diffAgentSpecifications(workspaceId: string, leftHash: string, rightHash: string): Promise<{ changes: AgentSpecificationDiffEntry[] }> {
    return this.call({ method: 'POST', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/diff`, body: { leftHash, rightHash } });
  }

  listAgentSpecificationLineage(workspaceId: string, hash: string): Promise<{ items: AgentSpecificationMetadata[] }> {
    return this.call({ method: 'GET', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}/lineage` });
  }

  publishAgentSpecification(workspaceId: string, hash: string): Promise<AgentSpecificationRecord> {
    return this.call({ method: 'POST', path: `/workspaces/${encodeURIComponent(workspaceId)}/agent-specifications/${encodeURIComponent(hash)}/publish` });
  }

  enqueueExecution(input: { workspaceId: string; agentHash: string; inputs: Record<string, unknown>; idempotencyKey: string; maxAttempts?: number }): Promise<ExecutionJob> {
    return this.call({ method: 'POST', idempotent: true, path: `/workspaces/${encodeURIComponent(input.workspaceId)}/execution-jobs`, body: { agentHash: input.agentHash, inputs: input.inputs, idempotencyKey: input.idempotencyKey, ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }) } });
  }

  getExecution(workspaceId: string, id: string): Promise<ExecutionJob> {
    return this.call({ method: 'GET', path: `/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs/${encodeURIComponent(id)}` });
  }

  cancelExecution(workspaceId: string, id: string): Promise<ExecutionJob> {
    return this.call({ method: 'POST', path: `/workspaces/${encodeURIComponent(workspaceId)}/execution-jobs/${encodeURIComponent(id)}/cancel` });
  }

  getExecutionMetrics(): Promise<ExecutionQueueMetrics> {
    return this.call({ method: 'GET', path: '/execution-jobs/metrics' });
  }

  /** List the newest evidence records visible to the authenticated organization. */
  listEvidence(options: { limit?: number; before?: string; eventType?: EvidenceEventType; agentHash?: string; traceId?: string; workspaceId?: string } = {}): Promise<{ items: EvidenceRecord[]; total: number }> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.before !== undefined) params.set('before', options.before);
    if (options.eventType !== undefined) params.set('eventType', options.eventType);
    if (options.agentHash !== undefined) params.set('agentHash', options.agentHash);
    if (options.traceId !== undefined) params.set('traceId', options.traceId);
    if (options.workspaceId !== undefined) params.set('workspaceId', options.workspaceId);
    const query = params.toString();
    return this.call({ method: 'GET', path: `/evidence${query ? `?${query}` : ''}` });
  }

  /** List evidence for one trace in chronological order. */
  listTraceEvidence(traceId: string): Promise<{ traceId: string; items: EvidenceRecord[]; total: number }> {
    return this.call({ method: 'GET', path: `/traces/${encodeURIComponent(traceId)}/evidence` });
  }
}

// Re-export the framework integrations from sub-paths so callers
// can import everything from the package root.
export {
  withPromptsheon,
  type PromptsheonVercelOptions,
  type VercelLanguageModel,
} from './integrations/vercel-ai-sdk.js';
export {
  PromptsheonLLM,
  type PromptsheonLlamaindexOptions,
  type LlamaindexMessageLike,
  type LlamaindexCompletionRequest,
  type LlamaindexCompletionResponse,
} from './integrations/llamaindex.js';
export {
  PromptsheonGenerator,
  type PromptsheonHaystackOptions,
  type HaystackPrompt,
  type HaystackAnswer,
} from './integrations/haystack.js';
