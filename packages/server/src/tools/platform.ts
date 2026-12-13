import { z } from 'zod';
import { PLATFORM_TOOL_SPECS, type Capability, type Dataset, type DatasetCase, type EvalResult, type EvalRun, type Execution, type Release } from '@promptsheon/shared';
import { NO_REACH, type DataClass, type ToolAdapter, type ToolInvocationContext } from '../application/execution-ports.js';
import { describeRefusal, type AutonomyGovernor } from '../application/autonomy-governor.js';
import type { DecisionRecord } from '../repos/decisions.js';

/** Default and largest number of agents `platform.agents.list` returns. */
const DEFAULT_AGENTS = 20;
const MAX_AGENTS = 50;
/** Default and largest number of runs `platform.runs.recent` returns. */
const DEFAULT_RUNS = 10;
const MAX_RUNS = 20;
/** Default and largest number of evaluation runs `platform.evals.results` returns. */
const DEFAULT_EVAL_RUNS = 3;
const MAX_EVAL_RUNS = 5;
/** Most failing cases listed for one evaluation run; the rest are counted. */
export const MAX_FAILING_CASES = 10;
/** Most recent releases of an agent whose evaluation runs are read. */
const MAX_RELEASES_SCANNED = 20;
/** Longest preview of a run's or case's input, output or expected text, in characters. */
export const PREVIEW_CHARS = 200;
/** Longest error message or description handed to a model, in characters. */
export const MESSAGE_CHARS = 500;
/** Longest serialized case inputs, or expected text, a proposal may carry. */
const MAX_CASE_CHARS = 20_000;
/** Most cases one run may propose to one dataset, so a looping agent cannot flood the review queue. */
export const MAX_PROPOSALS_PER_RUN = 5;
/** Most earlier proposals of a dataset read to find a retried or excess one. */
const PROPOSAL_SCAN_LIMIT = 500;
/** Decision action under which a proposed case is recorded. */
export const CASE_PROPOSED_ACTION = 'dataset.case.proposed';
/** Release states in which a release serves traffic. */
const SERVING: ReadonlySet<Release['status']> = new Set(['active', 'canary']);

/** The organization's agents. */
export interface PlatformCapabilities {
  findManyInOrg(organizationId: string, opts: { page: number; pageSize: number }): { items: Capability[]; total: number };
  findByIdInOrg(id: string, organizationId: string): Capability | null;
}

/** The organization's releases. */
export interface PlatformReleases {
  findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Release[];
  findByIdInOrg(id: string, organizationId: string): Release | null;
}

/**
 * Runs of one agent, newest first. Not scoped to an organization: callers
 * must first find the agent in the run's organization.
 */
export interface PlatformExecutions {
  findRecent(capabilityId: string, limit?: number): Execution[];
}

/** Evaluation runs of the organization's releases and their per-case results. */
export interface PlatformEvals {
  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[];
  /** Results of one run; callers must first find the run in the organization. */
  findResultsByRunId(runId: string): EvalResult[];
}

/** The organization's datasets and their cases. */
export interface PlatformDatasets {
  findByIdInOrg(id: string, organizationId: string): Dataset | null;
  findCasesInOrg(datasetId: string, organizationId: string): DatasetCase[] | null;
}

/** Where proposed cases wait for review: the organization's decision records. */
export interface CaseProposals {
  list(organizationId: string, options: { subjectKind?: string; subjectId?: string; limit: number }): DecisionRecord[];
}

/** The brakes a proposal passes: the kill switch, the autonomy level and the daily caps; and the record it leaves. */
export type ProposalGovernor = Pick<AutonomyGovernor, 'permit' | 'recordPlatform'>;

/** What the platform tools read and write; each port is scoped to an organization by its caller. */
export interface PlatformToolDeps {
  capabilities: PlatformCapabilities;
  releases: PlatformReleases;
  executions: PlatformExecutions;
  evals: PlatformEvals;
  datasets: PlatformDatasets;
  proposals: CaseProposals;
  governor: ProposalGovernor;
}

const Id = z.string().trim().min(1).max(255);
const AgentsListInput = z.object({ limit: z.number().int().min(1).max(MAX_AGENTS).optional() }).strict();
const RunsRecentInput = z.object({ capabilityId: Id, limit: z.number().int().min(1).max(MAX_RUNS).optional() }).strict();
const EvalResultsInput = z.object({ releaseId: Id.optional(), capabilityId: Id.optional(), limit: z.number().int().min(1).max(MAX_EVAL_RUNS).optional() })
  .strict()
  .refine((input) => (input.releaseId === undefined) !== (input.capabilityId === undefined), { message: 'give exactly one of releaseId or capabilityId' });
const ProposeCaseInput = z.object({
  datasetId: Id,
  inputs: z.record(z.string(), z.unknown()).refine((inputs) => JSON.stringify(inputs).length <= MAX_CASE_CHARS, { message: `inputs exceed ${MAX_CASE_CHARS} characters` }),
  expected: z.string().trim().min(1).max(MAX_CASE_CHARS),
  description: z.string().trim().max(MESSAGE_CHARS).optional(),
  rationale: z.string().trim().min(1).max(2_000),
}).strict();
/** The part of a recorded proposal's evidence read back to find a retry or count a run's proposals. */
const ProposalEvidence = z.object({ executionId: z.string(), idempotencyKey: z.string().optional() });

/**
 * The catalog entry for a platform tool. Platform tools touch nothing
 * outside the run, so they need no reach.
 */
function catalogSpec(name: string, dataClass: DataClass) {
  const spec = PLATFORM_TOOL_SPECS[name];
  if (!spec) throw new Error(`tool catalog has no spec for ${name}`);
  return { ...spec, reach: NO_REACH, dataClass };
}

function parse<T>(schema: z.ZodType<T>, input: Record<string, unknown>, tool: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`${tool} input is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
  return parsed.data;
}

/** `text` cut to `max` characters, marked with an ellipsis when cut. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function releaseView(release: Release): Record<string, unknown> {
  return { environment: release.environment, releaseId: release.id, version: release.capabilityVersion, status: release.status, canaryPercent: release.canaryPercent };
}

function runView(run: Execution): Record<string, unknown> {
  return {
    id: run.id,
    at: run.timestamp,
    environment: run.environment,
    status: run.error === '' ? 'succeeded' : 'failed',
    ...(run.error === '' ? {} : { error: clip(run.error, MESSAGE_CHARS) }),
    costUsd: run.costUsd,
    latencyMs: run.latencyMs,
    totalTokens: run.totalTokens,
    model: run.model,
    inputPreview: clip(run.inputs, PREVIEW_CHARS),
    outputPreview: clip(run.outputs, PREVIEW_CHARS),
  };
}

/**
 * Tools through which an agent uses the platform for its own organization:
 * Architect, Steward and observer agents read the organization's agents,
 * their runs and evaluations, and propose evaluation cases, without a
 * person in the loop. They are ordinary registry tools, so the tool policy
 * decides every call. The organization always comes from the invocation
 * context, never from the model's arguments; an id of another organization
 * answers exactly like a missing one. Reads return the organization's
 * internal data, bounded and clipped. The one write,
 * `platform.datasets.propose_case`, never changes a dataset: it records a
 * proposal for a person or the autonomy governor to accept, and is
 * classed `confidential` so a default grant (which caps data at `internal`)
 * does not cover it; a person must grant it deliberately.
 */
export function createPlatformToolAdapters(deps: PlatformToolDeps): readonly ToolAdapter[] {
  return [
    {
      ...catalogSpec('platform.agents.list', 'internal'),
      invoke: async (input, context) => {
        const { limit } = parse(AgentsListInput, input, 'platform.agents.list');
        const page = deps.capabilities.findManyInOrg(context.organizationId, { page: 1, pageSize: limit ?? DEFAULT_AGENTS });
        return {
          agents: page.items.map((capability) => ({
            id: capability.id,
            name: capability.name,
            description: clip(capability.description, MESSAGE_CHARS),
            releases: deps.releases.findByCapabilityIdInOrg(capability.id, context.organizationId)
              .filter((release) => SERVING.has(release.status))
              .sort((left, right) => left.environment.localeCompare(right.environment) || right.capabilityVersion - left.capabilityVersion)
              .map(releaseView),
          })),
          total: page.total,
          truncated: page.total > page.items.length,
        };
      },
    },
    {
      ...catalogSpec('platform.runs.recent', 'internal'),
      invoke: async (input, context) => {
        const { capabilityId, limit } = parse(RunsRecentInput, input, 'platform.runs.recent');
        // The execution port is not scoped: the agent must be found in the run's organization first.
        if (!deps.capabilities.findByIdInOrg(capabilityId, context.organizationId)) return notFound('agent', capabilityId);
        return { found: true, capabilityId, runs: deps.executions.findRecent(capabilityId, limit ?? DEFAULT_RUNS).map(runView) };
      },
    },
    {
      ...catalogSpec('platform.evals.results', 'internal'),
      invoke: async (input, context) => {
        const { releaseId, capabilityId, limit } = parse(EvalResultsInput, input, 'platform.evals.results');
        const runs = evalRunsOf(deps, context.organizationId, { releaseId, capabilityId });
        if (runs === null) return releaseId === undefined ? notFound('agent', capabilityId ?? '') : notFound('release', releaseId);
        return { found: true, runs: runs.slice(0, limit ?? DEFAULT_EVAL_RUNS).map((run) => evalRunView(deps, context.organizationId, run)) };
      },
    },
    {
      // Writes into a dataset that future releases are held to: classed above a default grant.
      ...catalogSpec('platform.datasets.propose_case', 'confidential'),
      invoke: async (input, context) => proposeCase(deps, parse(ProposeCaseInput, input, 'platform.datasets.propose_case'), context),
    },
  ];
}

function notFound(kind: 'agent' | 'release' | 'dataset', id: string): Record<string, unknown> {
  return { found: false, id, note: `No such ${kind} in this organization. Use platform.agents.list to find ids.` };
}

/** Evaluation runs of a release, or of an agent's recent releases, newest first; null when the release or agent is not the organization's. */
function evalRunsOf(deps: PlatformToolDeps, organizationId: string, subject: { releaseId: string | undefined; capabilityId: string | undefined }): EvalRun[] | null {
  if (subject.releaseId !== undefined) {
    if (!deps.releases.findByIdInOrg(subject.releaseId, organizationId)) return null;
    return deps.evals.findRunsByReleaseIdInOrg(subject.releaseId, organizationId);
  }
  if (subject.capabilityId === undefined || !deps.capabilities.findByIdInOrg(subject.capabilityId, organizationId)) return null;
  return deps.releases.findByCapabilityIdInOrg(subject.capabilityId, organizationId)
    .slice(0, MAX_RELEASES_SCANNED)
    .flatMap((release) => deps.evals.findRunsByReleaseIdInOrg(release.id, organizationId))
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

/**
 * One evaluation run with up to {@link MAX_FAILING_CASES} failing cases. A
 * sealed dataset's per-case results show which held-out cases the agent
 * misses, so for one (or a dataset no longer found) only the aggregate score
 * is given: no failing case, not even its id.
 */
function evalRunView(deps: PlatformToolDeps, organizationId: string, run: EvalRun): Record<string, unknown> {
  const failing = deps.evals.findResultsByRunId(run.id).filter((result) => !result.passed);
  const dataset = deps.datasets.findByIdInOrg(run.datasetId, organizationId);
  const open = dataset !== null && !dataset.sealed;
  const cases = open ? new Map((deps.datasets.findCasesInOrg(run.datasetId, organizationId) ?? []).map((item) => [item.id, item])) : new Map<string, DatasetCase>();
  return {
    id: run.id,
    releaseId: run.releaseId,
    datasetId: run.datasetId,
    source: run.source,
    scorer: run.scorer,
    status: run.status,
    score: run.score,
    passed: run.passed,
    failed: run.failed,
    total: run.total,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    ...(open ? {} : { caseDetail: 'withheld: the dataset is sealed' }),
    failingCases: (open ? failing.slice(0, MAX_FAILING_CASES) : []).map((result) => {
      const testCase = result.caseId === null ? undefined : cases.get(result.caseId);
      return {
        caseId: result.caseId,
        seq: result.seq,
        ...(testCase ? { inputPreview: clip(testCase.inputs, PREVIEW_CHARS), expectedPreview: clip(testCase.expected, PREVIEW_CHARS) } : {}),
        actualPreview: clip(result.actual, PREVIEW_CHARS),
        ...(result.error === '' ? {} : { error: clip(result.error, MESSAGE_CHARS) }),
      };
    }),
    failingCasesOmitted: open ? Math.max(0, failing.length - MAX_FAILING_CASES) : 0,
  };
}

/**
 * Records a proposed case as a platform decision on the dataset, for a
 * person or the autonomy governor to accept; the dataset itself is not
 * changed. A retried call (same idempotency key) returns the proposal it
 * already made, and a run may propose at most {@link MAX_PROPOSALS_PER_RUN}
 * cases to one dataset.
 */
function proposeCase(deps: PlatformToolDeps, proposal: z.infer<typeof ProposeCaseInput>, context: ToolInvocationContext): Record<string, unknown> {
  const { organizationId, executionId, idempotencyKey } = context;
  const dataset = deps.datasets.findByIdInOrg(proposal.datasetId, organizationId);
  if (!dataset) return { proposed: false, ...notFound('dataset', proposal.datasetId) };
  // A sealed dataset holds the cases a build is tested on; the agent being built must not shape it.
  if (dataset.sealed) return { proposed: false, found: true, id: dataset.id, note: 'The dataset is sealed and takes no proposals.' };
  const earlier = deps.proposals.list(organizationId, { subjectKind: 'dataset', subjectId: dataset.id, limit: PROPOSAL_SCAN_LIMIT })
    .filter((record) => record.action === CASE_PROPOSED_ACTION)
    .flatMap((record) => {
      const evidence = ProposalEvidence.safeParse(record.evidence);
      return evidence.success && evidence.data.executionId === executionId ? [{ id: record.id, ...evidence.data }] : [];
    });
  const retried = idempotencyKey === undefined ? undefined : earlier.find((record) => record.idempotencyKey === idempotencyKey);
  if (retried) return filed(retried.id, dataset.id);
  if (earlier.length >= MAX_PROPOSALS_PER_RUN) {
    return { proposed: false, found: true, id: dataset.id, note: `This run already proposed ${MAX_PROPOSALS_PER_RUN} cases to the dataset; no more are taken.` };
  }
  // Filing a proposal is an autonomous action: halted, below the propose level, or over the daily caps, nothing is filed.
  const permit = deps.governor.permit(organizationId, 'evolve');
  if (!permit.ok) return { proposed: false, found: true, id: dataset.id, note: `No proposal was filed: ${describeRefusal(permit.refusal)}.` };
  const record = deps.governor.recordPlatform(organizationId, {
    actorId: `agent-run:${executionId}`,
    action: CASE_PROPOSED_ACTION,
    subjectKind: 'dataset',
    subjectId: dataset.id,
    reason: proposal.rationale,
    evidence: {
      status: 'awaiting-review',
      executionId,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      // Shaped as a dataset case, so accepting it adds exactly this.
      case: { inputs: JSON.stringify(proposal.inputs), expected: proposal.expected, description: proposal.description ?? '' },
    },
  });
  return filed(record.id, dataset.id);
}

function filed(proposalId: string, datasetId: string): Record<string, unknown> {
  return {
    proposed: true,
    proposalId,
    datasetId,
    status: 'awaiting-review',
    note: 'The case was not added. A person or the autonomy governor decides whether it joins the dataset.',
  };
}
