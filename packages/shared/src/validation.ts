import { z } from 'zod';
import { FilesystemReachSchema, NetworkReachSchema, SecretsReachSchema } from './agent-specification.js';
import { validateRegexPattern } from './regex-safety.js';
import { CANARY_SEGMENT_MAX_LENGTH, describeCanarySegmentError, parseCanarySegment } from './canary-segment.js';
import { DEFAULT_LLM_MODEL, DEFAULT_LLM_PROVIDER, DEFAULT_NODE_TIMEOUT_MS, LLM_PROVIDERS } from './types/config.js';
import { ALERT_RULE_TYPES } from './types/alert.js';
import type { Manifest, SubCapabilityManifest } from './types/manifest.js';
import { RELATION_TYPES, isValidActor, isValidConceptId } from './knowledge/okf.js';

/** The longest branch name a repository accepts. */
export const BRANCH_NAME_MAX_LENGTH = 120;

/**
 * A repository branch name, trimmed: letters, digits, ".", "_", "-" and "/".
 * The server's branch routes and the console's branch forms both use it.
 */
export const BranchNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a branch name.')
  .max(BRANCH_NAME_MAX_LENGTH, `Use at most ${BRANCH_NAME_MAX_LENGTH} characters.`)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Use only letters, digits, ".", "_", "-" and "/".');

/*
 * An update schema is built from these default-free fields rather than from
 * its create schema: `.partial()` keeps a field's `.default()`, so a body that
 * leaves the field out would parse with the default and overwrite the stored
 * value.
 */
const WorkspaceFields = {
  name: z.string().min(1).max(255),
  organization: z.string().max(255),
};
const DescribedFields = {
  name: z.string().min(1).max(255),
  description: z.string().max(2000),
};

/** Zod schema validating the request body that creates a workspace. */
export const CreateWorkspaceSchema = z.object({
  ...WorkspaceFields,
  organization: WorkspaceFields.organization.optional().default(''),
});
/** Zod schema validating the request body that updates a workspace; a field left out keeps its stored value. */
export const UpdateWorkspaceSchema = z.object(WorkspaceFields).partial();

/** Zod schema validating the request body that creates a project. */
export const CreateProjectSchema = z.object({
  workspaceId: z.string().uuid(),
  ...DescribedFields,
  description: DescribedFields.description.optional().default(''),
});
/** Zod schema validating the request body that updates a project; a field left out keeps its stored value. */
export const UpdateProjectSchema = z.object(DescribedFields).partial();

/** Zod schema validating the request body that creates a capability. */
export const CreateCapabilitySchema = z.object({
  projectId: z.string().uuid(),
  ...DescribedFields,
  description: DescribedFields.description.optional().default(''),
});
/** Zod schema validating the request body that updates a capability; a field left out keeps its stored value. */
export const UpdateCapabilitySchema = z.object(DescribedFields).partial().extend({
  selfEvolveEnabled: z.boolean().optional(),
  selfEvolveMinScore: z.number().min(0).max(1).optional(),
  selfEvolveMaxRevisions: z.number().int().min(1).max(20).optional(),
  selfEvolveCooldownSec: z.number().int().min(0).max(604800).optional(),
  selfEvolveTargetEnv: z.enum(['', 'dev', 'staging', 'prod']).optional(),
  selfEvolveDatasetId: z.union([z.string().uuid(), z.literal('')]).optional(),
});

/** The longest repository path a capability may be bound to (the migration's CHECK). */
export const MAX_BOUND_PATH_LENGTH = 500;

/**
 * Zod schema validating the request body that binds a capability to one file
 * of a repository branch. A `.json` path holds a whole manifest; any other
 * path holds the system prompt, applied to the capability's newest version.
 */
export const BindCapabilitySchema = z.object({
  repositoryId: z.string().trim().min(1).max(255),
  branch: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(MAX_BOUND_PATH_LENGTH),
});

/** Zod schema validating a prompt config. */
export const PromptConfigSchema = z.object({
  systemPrompt: z.string().min(1),
  userTemplate: z.string().default(''),
});

/** Zod schema accepting one of the {@link LLM_PROVIDERS} the server can call. */
export const LlmProviderSchema = z.enum(LLM_PROVIDERS);

/** Zod schema validating a model policy. */
export const ModelPolicySchema = z.object({
  provider: z.string().min(1),
  modelId: z.string().min(1),
  temperature: z.number().min(0).max(2).default(0.7),
  maxTokens: z.number().int().min(1).max(100000).default(4096),
  topP: z.number().min(0).max(1).optional(),
  stopSequences: z.array(z.string()).optional(),
});

/** Zod schema validating a runtime policy. */
export const RuntimePolicySchema = z.object({
  timeoutMs: z.number().int().min(1).max(600000).default(30000),
  nodeTimeoutMs: z.number().int().min(1).max(300000).default(DEFAULT_NODE_TIMEOUT_MS),
  totalTimeoutMs: z.number().int().min(1).max(3600000).default(300000),
  maxRetries: z.number().int().min(0).max(10).default(3),
  canaryPercent: z.number().int().min(0).max(100).default(0),
  concurrencyLimit: z.number().int().min(1).max(1000).default(10),
});

/** Zod schema validating a context contract. */
export const ContextContractSchema = z.object({
  inputsSchema: z.record(z.string(), z.unknown()),
  outputsSchema: z.record(z.string(), z.unknown()),
  requiredContextVars: z.array(z.string()).default([]),
});

/** Zod schema validating a memory config. */
export const MemoryConfigSchema = z.object({
  enabled: z.boolean().default(false),
  type: z.enum(['stateless', 'session', 'persistent']).default('stateless'),
  retentionSec: z.number().int().min(0).optional(),
});

/** Guardrail kinds a manifest may declare. */
export const GUARDRAIL_TYPES = ['regex', 'schema', 'llm-judge', 'blocklist', 'pii-redaction'] as const;
/** What a failing guardrail does: stop the run, log it, or rewrite the value. */
export const GUARDRAIL_FAILURE_MODES = ['block', 'warn', 'redact'] as const;

/**
 * A single guardrail declaration. Rejects configurations that could never be
 * enforced safely: regex patterns that are invalid or can backtrack
 * catastrophically, and blocking `llm-judge` guardrails (not yet implemented,
 * so a block would fail every run closed).
 */
export const GuardrailSpecSchema = z
  .object({
    type: z.enum(GUARDRAIL_TYPES),
    config: z.record(z.string(), z.unknown()),
    enabled: z.boolean().default(true),
    onFailure: z.enum(GUARDRAIL_FAILURE_MODES).default('block'),
  })
  .superRefine((spec, ctx) => {
    if (spec.type === 'regex') {
      const pattern = spec.config['pattern'];
      const rejection = typeof pattern === 'string' ? validateRegexPattern(pattern) : 'pattern must be a string';
      if (rejection) ctx.addIssue({ code: 'custom', path: ['config', 'pattern'], message: rejection });
    }
    if (spec.type === 'llm-judge' && spec.onFailure === 'block') {
      ctx.addIssue({
        code: 'custom',
        path: ['onFailure'],
        message: 'llm-judge guardrails are not implemented; use onFailure "warn" or remove the guardrail',
      });
    }
  });

/** Zod schema validating a tool spec. */
export const ToolSpecSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()),
  config: z.record(z.string(), z.unknown()).default({}),
});

/** Zod schema validating a mcp server spec. */
export const McpServerSpecSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  tools: z.array(z.string()).default([]),
  auth: z.record(z.string(), z.unknown()).optional(),
});

/** Zod schema validating an observability config. */
export const ObservabilityConfigSchema = z.object({
  logInputs: z.boolean().default(true),
  logOutputs: z.boolean().default(true),
  trackLatency: z.boolean().default(true),
  trackCost: z.boolean().default(true),
});

/** Zod schema validating a hook config. */
export const HookConfigSchema = z.object({
  beforeInvocation: z.boolean().default(false),
  afterInvocation: z.boolean().default(false),
  beforeModelCall: z.boolean().default(false),
  afterModelCall: z.boolean().default(false),
  beforeToolCall: z.boolean().default(false),
  afterToolCall: z.boolean().default(false),
});

/** Zod schema validating a retry spec. */
export const RetrySpecSchema = z.object({
  kind: z.enum(['constant', 'linear', 'exponential']).default('exponential'),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  baseDelayMs: z.number().int().min(100).default(1000),
  maxDelayMs: z.number().int().min(1000).default(10000),
});

/** Zod schema validating a limits spec. */
export const LimitsSpecSchema = z.object({
  turns: z.number().int().min(1).optional(),
  /** Most input tokens one model call may send; a call projected above it is refused before it is made. */
  inputTokens: z.number().int().min(1).optional(),
  outputTokens: z.number().int().min(1).optional(),
  totalTokens: z.number().int().min(1).optional(),
});

/** Zod schema validating a state config. */
export const StateConfigSchema = z.object({
  enabled: z.boolean().default(false),
  type: z.enum(['stateless', 'session', 'persistent']).default('stateless'),
  retentionSec: z.number().int().min(0).optional(),
});

/** Zod schema validating a storage config. */
export const StorageConfigSchema = z.object({
  kind: z.enum(['test', 'custom']).default('test'),
  path: z.string().optional(),
});

/** Zod schema validating a conversation manager config. */
export const ConversationManagerConfigSchema = z.object({
  kind: z.enum(['sliding-window', 'summarizing']).default('sliding-window'),
  windowSize: z.number().int().min(1).optional(),
  summaryRatio: z.number().min(0).max(1).optional(),
});

/** Zod schema validating an evaluation config. */
export const EvaluationConfigSchema = z.object({
  datasets: z.array(z.string()),
  scorers: z.array(z.string()),
  passThreshold: z.number().min(0).max(1),
  primaryScorer: z.string().optional(),
});

/** Zod schema validating a manifest edge. */
export const ManifestEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  mapping: z.record(z.string(), z.string()).default({}),
});

/** A node of a manifest graph; a node is a sub-capability manifest. */
export type ManifestNodeInput = SubCapabilityManifest;

/** Zod schema validating a sub capability manifest. */
export const SubCapabilityManifestSchema: z.ZodType<SubCapabilityManifest> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().default(''),
    goal: z.string().min(1),
    manifest: ManifestSchema,
    dependsOn: z.array(z.string()).default([]),
    preGuardrails: z.array(GuardrailSpecSchema).default([]),
    postGuardrails: z.array(GuardrailSpecSchema).default([]),
    observability: ObservabilityConfigSchema,
    hooks: HookConfigSchema,
    retry: RetrySpecSchema,
    conversationManager: ConversationManagerConfigSchema,
    state: StateConfigSchema,
    storage: StorageConfigSchema.optional(),
    limits: LimitsSpecSchema,
  }),
);

/**
 * Zod schema for a capability manifest: prompt, model, runtime policy, graph nodes and edges,
 * tools, guardrails and evaluation intent. Every manifest is validated against it before it is
 * stored or executed.
 */
export const ManifestSchema: z.ZodType<Manifest> = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  prompt: PromptConfigSchema,
  model: ModelPolicySchema,
  runtime: RuntimePolicySchema,
  context: ContextContractSchema,
  memory: MemoryConfigSchema,
  guardrails: z.object({
    pre: z.array(GuardrailSpecSchema).default([]),
    post: z.array(GuardrailSpecSchema).default([]),
  }),
  tools: z.array(ToolSpecSchema).default([]),
  mcpServers: z.array(McpServerSpecSchema).default([]),
  evaluation: EvaluationConfigSchema,
  nodes: z.array(SubCapabilityManifestSchema).default([]),
  edges: z.array(ManifestEdgeSchema).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().default(''),
  updatedAt: z.string().default(''),
}).superRefine((manifest, ctx) => {
  validateDag(manifest as unknown as { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string }> }, ctx);
});

function validateDag(
  manifest: { nodes: Array<{ id: string }>; edges: Array<{ from: string; to: string }> },
  ctx: z.RefinementCtx,
): void {
  const ids = new Set(manifest.nodes.map((n) => n.id));
  for (const node of manifest.nodes) {
    if (!node.id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Node id must not be empty',
      });
    }
  }
  for (const edge of manifest.edges) {
    if (!ids.has(edge.from)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Edge references missing source node: ${edge.from}`,
      });
    }
    if (!ids.has(edge.to)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Edge references missing target node: ${edge.to}`,
      });
    }
  }
  const adj = new Map<string, string[]>();
  for (const node of manifest.nodes) adj.set(node.id, []);
  for (const edge of manifest.edges) {
    adj.get(edge.from)?.push(edge.to);
  }
  const color = new Map<string, 0 | 1 | 2>();
  for (const node of manifest.nodes) color.set(node.id, 0);
  function visit(node: string, stack: string[]): void {
    const c = color.get(node);
    if (c === 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `DAG cycle detected: ${[...stack, node].join(' -> ')}`,
      });
      return;
    }
    if (c === 2) return;
    color.set(node, 1);
    for (const next of adj.get(node) ?? []) {
      visit(next, [...stack, node]);
    }
    color.set(node, 2);
  }
  for (const node of manifest.nodes) {
    if (color.get(node.id) === 0) visit(node.id, []);
  }
}

/** Zod schema validating the request body that creates a release. */
export const CreateReleaseSchema = z.object({
  capabilityId: z.string().uuid(),
  capabilityVersion: z.number().int().positive(),
  environment: z.enum(['dev', 'staging', 'prod']),
  canaryPercent: z.number().int().min(0).max(100).optional().default(0),
});

/** The longest evaluation window a canary rule accepts: thirty days, in seconds. */
export const CANARY_WINDOW_MAX_SECONDS = 30 * 24 * 60 * 60;

/**
 * The share of a canary's live runs, and of its stable release's runs in the canary's segment,
 * scored with the release's scorers when its rule sets none: one in twenty. Each sample a judged
 * scorer scores is a model call billed to the organization.
 */
export const DEFAULT_CANARY_LIVE_SAMPLE_RATE = 0.05;

/** Re-exported so the console's quota form shows the server's default per-run cap without importing the types barrel. */
export { DEFAULT_RUN_CAP_PERCENT } from './types/user-quota.js';

/**
 * Zod schema validating a canary rule (`PUT /api/releases/:id/canary-rule`). The rule replaces the
 * stored one whole: a window, segment or live sample rate left out, or null, is cleared (the rate
 * then reads as {@link DEFAULT_CANARY_LIVE_SAMPLE_RATE}; 0 turns live scoring off). A segment
 * expression must parse (see `parseCanarySegment`); the issue names what is wrong and where.
 */
export const CanaryRuleSchema = z.object({
  percent: z.number().int().min(0).max(100),
  windowSeconds: z.number().int().min(1).max(CANARY_WINDOW_MAX_SECONDS).nullable().optional(),
  liveSampleRate: z.number().min(0).max(1).nullable().optional(),
  segmentExpr: z.string().max(CANARY_SEGMENT_MAX_LENGTH).nullable().optional().superRefine((source, ctx) => {
    if (source === null || source === undefined) return;
    const parsed = parseCanarySegment(source);
    if (!parsed.ok) ctx.addIssue({ code: 'custom', message: `invalid segment expression: ${describeCanarySegmentError(parsed)}` });
  }),
});

/**
 * Zod schema validating the request body that creates a dataset. A `sealed`
 * dataset is a held-out test: only admins may create one, see its cases or
 * change it, so whoever builds an agent cannot tune it to what grades it.
 */
export const CreateDatasetSchema = z.object({
  capabilityId: z.string().uuid(),
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional().default(''),
  sealed: z.boolean().optional().default(false),
});

/** Whether `text` is the JSON of an object, the shape a dataset case's inputs take. */
function isJsonObjectText(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Zod schema validating the request body that adds a case to a dataset, or
 * replaces an existing case's inputs, expected answer and description.
 * `inputs` is the JSON object the agent is run on. `expected` is JSON when it
 * parses as JSON and is otherwise taken as the expected answer text, so
 * `Paris` and `"Paris"` expect the same plain-text answer.
 */
export const CreateDatasetCaseSchema = z.object({
  inputs: z.string().min(1).refine(isJsonObjectText, {
    message: 'inputs must be a JSON object, such as {"question": "What is the capital of France?"}',
  }),
  expected: z.string().min(1),
  description: z.string().max(2000).optional().default(''),
});

/** Zod schema validating the request body that creates an eval run. */
export const CreateEvalRunSchema = z.object({
  releaseId: z.string().uuid(),
  datasetId: z.string().uuid(),
  scorer: z.string().min(1),
});

/** Most datasets one eval suite runs. */
export const MAX_SUITE_DATASETS = 20;

/**
 * Zod schema validating the request body that sets the datasets an eval suite
 * runs (`PUT /api/eval-suites/:id/datasets`), in the order given; an empty
 * list leaves the suite grading only pasted outputs.
 */
export const SuiteDatasetsSchema = z.object({
  datasetIds: z.array(z.string().trim().min(1).max(255))
    .max(MAX_SUITE_DATASETS, `a suite runs at most ${MAX_SUITE_DATASETS} datasets`)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'each dataset may be picked once' }),
}).strict();

/**
 * Zod schema validating the request body that runs an eval suite's datasets
 * through the agent (`POST /api/eval-suites/:id/evaluate`). Without
 * `releaseId` the capability's current release is executed.
 */
export const EvaluateSuiteSchema = z.object({
  releaseId: z.string().trim().min(1).max(255).optional(),
}).strict();

/* Default-free alert rule fields; the update schema is built from them so a field left out keeps its stored value. */
const AlertRuleFields = {
  name: z.string().min(1).max(255),
  type: z.enum(ALERT_RULE_TYPES),
  severity: z.enum(['info', 'warning', 'critical']),
  enabled: z.boolean(),
  threshold: z.number(),
  duration: z.number().int(),
  window: z.number().int(),
  config: z.record(z.string(), z.unknown()).optional(),
};
/** Zod schema validating the request body that creates an alert rule. */
export const CreateAlertRuleSchema = z.object({
  ...AlertRuleFields,
  enabled: AlertRuleFields.enabled.default(true),
  threshold: AlertRuleFields.threshold.default(0),
  duration: AlertRuleFields.duration.default(0),
  window: AlertRuleFields.window.default(0),
});
/** Zod schema validating the request body that updates an alert rule; a field left out keeps its stored value. */
export const UpdateAlertRuleSchema = z.object(AlertRuleFields).partial();

/**
 * A precondition's program and arguments as given directly: run as they are,
 * without a shell. The server checks the finer rules (no control characters,
 * the program on the operator's allow-list).
 */
const PreconditionArgvSchema = z.array(z.string().max(4096)).min(1).max(64);

/** A precondition's command typed as one line; the server splits it into an argv once, when written. */
const PreconditionCommandSchema = z.string().trim().min(1).max(8192);

const PreconditionTimeoutSchema = z.number().int().min(1).max(3600);

/** Only one of `argv` and `command` may say what a precondition runs. */
function oneCommandForm(value: { argv?: unknown; command?: unknown }): boolean {
  return value.argv === undefined || value.command === undefined;
}

/**
 * Zod schema validating the request body that creates a precondition. It
 * runs `argv`, or `command` split into an argv; exactly one is required.
 */
export const CreatePreconditionSchema = z.object({
  capabilityId: z.string().uuid(),
  name: z.string().min(1).max(255),
  argv: PreconditionArgvSchema.optional(),
  command: PreconditionCommandSchema.optional(),
  timeoutSec: PreconditionTimeoutSchema.default(60),
  enabled: z.boolean().default(true),
})
  .refine(oneCommandForm, { message: 'give argv or command, not both' })
  .refine((value) => value.argv !== undefined || value.command !== undefined, { message: 'argv or command is required' });

/** Zod schema validating the request body that changes a precondition; `argv` and `command` replace each other. */
export const UpdatePreconditionSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  argv: PreconditionArgvSchema.optional(),
  command: PreconditionCommandSchema.optional(),
  timeoutSec: PreconditionTimeoutSchema.optional(),
  enabled: z.boolean().optional(),
}).refine(oneCommandForm, { message: 'give argv or command, not both' });

/** Zod schema validating the request body that creates a schedule. */
export const CreateScheduleSchema = z.object({
  workspaceId: z.string().uuid(),
  releaseId: z.string().uuid(),
  kind: z.string().min(1),
  cron: z.string().min(1),
  enabled: z.boolean().default(true),
});

/** Zod schema validating the request body that creates an api key. */
export const CreateApiKeySchema = z.object({
  name: z.string().min(1).max(255),
  role: z.enum(['admin', 'editor', 'reader']).default('reader'),
  expiresAt: z.string().datetime().optional(),
});

/** Zod schema validating the request body that creates a provider key. */
export const CreateProviderKeySchema = z.object({
  providerName: z.string().min(1),
  keyName: z.string().min(1),
  encryptedKey: z.string().min(1),
});

/** Bounds on an incoming webhook's configuration. */
export const INCOMING_WEBHOOK_LIMITS = {
  maxLabelLength: 120,
  maxEvents: 64,
  maxMappingEntries: 50,
} as const;

/** Names an inbound event type, as senders put it in `X-Webhook-Event`. */
const IncomingWebhookEventSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/, 'event types use letters, digits, _ . : -');

/** Names that would reach an object's prototype when used as a key. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Agent input name to dotted path into the delivery's JSON payload, such as
 * `{ "ref": "head_commit.id" }`. Empty means the payload object is the inputs.
 */
const IncomingWebhookInputMappingSchema = z
  .record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'input names are identifiers').refine((key) => !PROTOTYPE_KEYS.has(key), 'reserved input name'),
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,15}$/, 'paths are up to 16 dotted segments of letters, digits, _ and -')
      .refine((path) => !path.split('.').some((segment) => PROTOTYPE_KEYS.has(segment)), 'reserved path segment'),
  )
  .refine((mapping) => Object.keys(mapping).length <= INCOMING_WEBHOOK_LIMITS.maxMappingEntries, `at most ${INCOMING_WEBHOOK_LIMITS.maxMappingEntries} mapped inputs`);

const IncomingWebhookEventsSchema = z
  .array(IncomingWebhookEventSchema)
  .min(1)
  .max(INCOMING_WEBHOOK_LIMITS.maxEvents)
  .refine((events) => new Set(events).size === events.length, 'event types must be unique');

const AgentHashSchema = z.string().regex(/^[0-9a-f]{64}$/, 'agentHash is a SHA-256 hex digest');

/** Zod schema validating the request body that creates an incoming webhook. */
export const CreateIncomingWebhookSchema = z.strictObject({
  workspaceId: z.string().uuid(),
  label: z.string().trim().min(1).max(INCOMING_WEBHOOK_LIMITS.maxLabelLength),
  agentHash: AgentHashSchema,
  events: IncomingWebhookEventsSchema,
  inputMapping: IncomingWebhookInputMappingSchema.default({}),
});

/** Zod schema validating the request body that updates an incoming webhook. */
export const UpdateIncomingWebhookSchema = z
  .strictObject({
    label: z.string().trim().min(1).max(INCOMING_WEBHOOK_LIMITS.maxLabelLength),
    agentHash: AgentHashSchema,
    events: IncomingWebhookEventsSchema,
    inputMapping: IncomingWebhookInputMappingSchema,
    active: z.boolean(),
  })
  .partial()
  .refine((update) => Object.keys(update).length > 0, 'nothing to update');

/** Zod schema validating the request body that creates a notification group. */
export const CreateNotificationGroupSchema = z.object({
  name: z.string().min(1).max(255),
  channels: z.array(z.string()).default([]),
});

/** Zod schema validating the request body that creates a recommendation. */
export const CreateRecommendationSchema = z.object({
  capabilityVersionId: z.string().uuid(),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});
/** Zod schema validating the request body that creates a decision. */
export const CreateDecisionSchema = z.object({
  recommendationId: z.string().uuid(),
  payload: z.record(z.string(), z.unknown()),
});

/** Zod schema validating the request body that creates a lineage edge. */
export const CreateLineageEdgeSchema = z.object({
  capabilityId: z.string().uuid(),
  parentCapabilityId: z.string().uuid(),
  parentVersion: z.number().int().positive(),
  childCapabilityId: z.string().uuid(),
  childVersion: z.number().int().positive(),
  source: z.enum(['recommendation', 'manual', 'migration']),
  recommendationId: z.string().uuid().optional(),
  notes: z.record(z.string(), z.unknown()).optional().default({}),
});

/** Zod schema for `page` (default 1) and `pageSize` (default 20, at most 100) query parameters. */
export const PaginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * Merge an incoming draft manifest shape with safe defaults so a
 * partial editor payload (e.g. just {nodes, edges,
 * prompt.systemPrompt}) still validates against ManifestSchema.
 * The activation gate enforces the full shape on promote; this
 * helper exists so the editor's "Save" can persist drafts before
 * every field is filled in.
 *
 * Pass the raw body through `mergeDraftManifest` BEFORE
 * ManifestSchema.parse; the result is guaranteed to satisfy
 * ManifestSchema when the input is at least an object.
 */
export function mergeDraftManifest(input: unknown): Record<string, unknown> {
  const safe = (input as Record<string, unknown> | null | undefined) ?? {};
  if (typeof safe !== 'object' || Array.isArray(safe)) {
    throw new Error('manifest body must be a JSON object');
  }
  const out: Record<string, unknown> = { ...safe };
  if (typeof out['id'] !== 'string' || out['id'] === '') {
    out['id'] = 'manifest-draft';
  }
  if (typeof out['version'] !== 'number') {
    out['version'] = 1;
  }
  const prompt = (out['prompt'] ?? {}) as Record<string, unknown>;
  out['prompt'] = {
    systemPrompt:
      typeof prompt['systemPrompt'] === 'string' && prompt['systemPrompt']
        ? prompt['systemPrompt']
        : 'You are a helpful assistant.',
    userTemplate: typeof prompt['userTemplate'] === 'string' ? prompt['userTemplate'] : '{{input}}',
  };
  const model = (out['model'] ?? {}) as Record<string, unknown>;
  out['model'] = {
    provider: model['provider'] ?? DEFAULT_LLM_PROVIDER,
    modelId: model['modelId'] ?? DEFAULT_LLM_MODEL,
    temperature: typeof model['temperature'] === 'number' ? model['temperature'] : 0.7,
    maxTokens: typeof model['maxTokens'] === 'number' ? model['maxTokens'] : 4096,
  };
  const runtime = (out['runtime'] ?? {}) as Record<string, unknown>;
  out['runtime'] = {
    timeoutMs: runtime['timeoutMs'] ?? 30000,
    nodeTimeoutMs: runtime['nodeTimeoutMs'] ?? DEFAULT_NODE_TIMEOUT_MS,
    totalTimeoutMs: runtime['totalTimeoutMs'] ?? 300000,
    maxRetries: runtime['maxRetries'] ?? 3,
    canaryPercent: runtime['canaryPercent'] ?? 0,
    concurrencyLimit: runtime['concurrencyLimit'] ?? 10,
  };
  const context = (out['context'] ?? {}) as Record<string, unknown>;
  out['context'] = {
    inputsSchema: context['inputsSchema'] ?? {},
    outputsSchema: context['outputsSchema'] ?? {},
    requiredContextVars: context['requiredContextVars'] ?? [],
  };
  const memory = (out['memory'] ?? {}) as Record<string, unknown>;
  out['memory'] = {
    enabled: memory['enabled'] ?? false,
    type: memory['type'] ?? 'stateless',
  };
  const guardrails = (out['guardrails'] ?? {}) as Record<string, unknown>;
  out['guardrails'] = {
    pre: guardrails['pre'] ?? [],
    post: guardrails['post'] ?? [],
  };
  out['tools'] = out['tools'] ?? [];
  out['mcpServers'] = out['mcpServers'] ?? [];
  const evaluation = (out['evaluation'] ?? {}) as Record<string, unknown>;
  out['evaluation'] = {
    datasets: evaluation['datasets'] ?? [],
    scorers: evaluation['scorers'] ?? [],
    passThreshold: evaluation['passThreshold'] ?? 0.7,
    ...(evaluation['primaryScorer'] ? { primaryScorer: evaluation['primaryScorer'] } : {}),
  };
  out['nodes'] = out['nodes'] ?? [];
  out['edges'] = out['edges'] ?? [];
  out['metadata'] = out['metadata'] ?? {};
  // Draft normalization must be deterministic. Runtime timestamps would
  // change the content hash between POST /api/manifests and
  // POST /api/capability-versions for the same sparse draft.
  out['createdAt'] = typeof out['createdAt'] === 'string' ? out['createdAt'] : '';
  out['updatedAt'] = typeof out['updatedAt'] === 'string' ? out['updatedAt'] : '';
  return out;
}

/** Size bounds on one knowledge concept accepted from a client or a curator agent. */
export const KNOWLEDGE_LIMITS = {
  bodyChars: 20_000,
  descriptionChars: 500,
  listItems: 30,
  relations: 50,
} as const;

/** Zod schema for a concept ID: lowercase `/`-separated path segments, not `index` or `log`. */
export const ConceptIdSchema = z.string().trim().refine(isValidConceptId, {
  message: 'concept ID must be lowercase path segments of a-z, 0-9, ".", "_" or "-", e.g. policies/refunds',
});

/** Zod schema for one typed ontology relation. */
export const KnowledgeRelationSchema = z.object({
  type: z.enum(RELATION_TYPES),
  target: ConceptIdSchema,
}).strict();

/** Zod schema for one provenance source of a concept (OKF §5.1). */
export const KnowledgeSourceSchema = z.object({
  resource: z.string().trim().min(1).max(2_000),
  id: z.string().trim().min(1).max(100).optional(),
  title: z.string().trim().max(300).optional(),
  author: z.string().trim().refine(isValidActor, { message: 'author must be an OKF actor' }).optional(),
  lastModified: z.iso.datetime({ offset: true }).optional(),
}).strict();

/**
 * Zod schema for the editable fields of a knowledge concept. Trust fields
 * (`generated`, `verified`) and lifecycle `status` are never client input:
 * the server sets them from the authenticated actor.
 */
export const KnowledgeConceptInputSchema = z.object({
  id: ConceptIdSchema,
  type: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(KNOWLEDGE_LIMITS.descriptionChars).default(''),
  resource: z.string().trim().min(1).max(2_000).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(KNOWLEDGE_LIMITS.listItems).default([]),
  aliases: z.array(z.string().trim().min(1).max(120)).max(KNOWLEDGE_LIMITS.listItems).default([]),
  relations: z.array(KnowledgeRelationSchema).max(KNOWLEDGE_LIMITS.relations).default([]),
  sources: z.array(KnowledgeSourceSchema).max(KNOWLEDGE_LIMITS.listItems).default([]),
  staleAfter: z.iso.datetime({ offset: true }).optional(),
  body: z.string().max(KNOWLEDGE_LIMITS.bodyChars).default(''),
}).strict();
/** Validated editable fields of a knowledge concept. */
export type KnowledgeConceptInput = z.output<typeof KnowledgeConceptInputSchema>;

export * from './dag-graph.js';
export * from './planned-dag.js';

/** Size limits of a conversation session, so one tenant cannot grow a session without bound. */
export const SESSION_LIMITS = {
  /** Messages one append request may add. */
  maxMessagesPerAppend: 100,
  /** Messages one session may hold. */
  maxMessagesPerSession: 1_000,
  /** Text blocks of one message. */
  maxBlocksPerMessage: 16,
  /** Characters of one text block. */
  maxTextChars: 32_000,
} as const;

/** One conversation message: a role and its text blocks. */
export const SessionMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z.array(z.strictObject({ text: z.string().max(SESSION_LIMITS.maxTextChars) }))
    .min(1)
    .max(SESSION_LIMITS.maxBlocksPerMessage),
});

/** Body of `POST /api/sessions`: no fields. */
export const CreateSessionSchema = z.strictObject({});

/** Body of `POST /api/sessions/:id/messages`. */
export const AppendSessionMessagesSchema = z.strictObject({
  messages: z.array(SessionMessageSchema).min(1).max(SESSION_LIMITS.maxMessagesPerAppend),
});

/**
 * What a permissions simulation asks about: an agent's tools, reach and
 * delegation, as a specification would grant them.
 */
export const SimulatePermissionsSchema = z.strictObject({
  tools: z.array(z.string().trim().min(1).max(128)).max(256),
  network: NetworkReachSchema,
  filesystem: FilesystemReachSchema,
  secrets: SecretsReachSchema,
  delegation: z.boolean().default(false),
});

/** One line of a diff hunk (see `diffLines` in `line-diff.ts`). */
export const DiffLineSchema = z.object({
  kind: z.enum(['context', 'add', 'remove']),
  text: z.string(),
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
});

/** One unified-diff hunk (see `diffLines` in `line-diff.ts`). */
export const DiffHunkSchema = z.object({
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  lines: z.array(DiffLineSchema),
});

/**
 * What a merge request's diff says about one file's content: its line hunks,
 * or why none are shown (a binary file, or one too large to diff in a request).
 */
export const MergeRequestFileContentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    hunks: z.array(DiffHunkSchema),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal('binary') }),
  z.object({ kind: z.literal('too_large') }),
]);

/** One file a merge request adds, changes or deletes, compared with its base. */
export const MergeRequestFileDiffSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted']),
  oldBlobOid: z.string().nullable(),
  newBlobOid: z.string().nullable(),
  oldSize: z.number().int().nonnegative(),
  newSize: z.number().int().nonnegative(),
  content: MergeRequestFileContentSchema,
});

/**
 * Answer of `GET /api/merge-requests/:id/diff`: the reviewed source commit's
 * files against the base they merge onto. The base is the target branch's head
 * while the request is open, and the head the target had when it was merged
 * once it is. `truncated` is set when more files changed than are listed.
 */
export const MergeRequestDiffSchema = z.object({
  mergeRequestId: z.string(),
  base: z.object({ ref: z.string(), commitOid: z.string().nullable(), treeOid: z.string() }),
  head: z.object({ commitOid: z.string(), treeOid: z.string() }),
  files: z.array(MergeRequestFileDiffSchema),
  truncated: z.boolean(),
});

/** Inferred type of {@link MergeRequestDiffSchema}. */
export type MergeRequestDiff = z.infer<typeof MergeRequestDiffSchema>;
/** Inferred type of {@link MergeRequestFileDiffSchema}. */
export type MergeRequestFileDiff = z.infer<typeof MergeRequestFileDiffSchema>;

/**
 * Answer of `GET /api/releases/:id/promotion-checks`: the gates a release must
 * pass before it may move to approved, canary or active, as the server judges
 * them now. `blockedBy` is the refusal a transition would give, or null when
 * every gate is met.
 */
export const ReleasePromotionChecksSchema = z.object({
  releaseId: z.string(),
  status: z.enum(['draft', 'review', 'approved', 'canary', 'active', 'rolled_back']),
  approvals: z.object({
    /** Approvals the maker-checker gate counts now: current approvers and admins other than the maker. */
    counted: z.number().int().nonnegative(),
    required: z.number().int().positive(),
    met: z.boolean(),
    /** Why the approvals do not satisfy the gate, or null when they do. */
    detail: z.string().nullable(),
  }),
  evaluation: z.object({ required: z.boolean(), met: z.boolean() }),
  signature: z.object({ required: z.boolean(), met: z.boolean() }),
  blockedBy: z.string().nullable(),
});

/** Inferred type of {@link ReleasePromotionChecksSchema}. */
export type ReleasePromotionChecks = z.infer<typeof ReleasePromotionChecksSchema>;

/**
 * Answer of `GET /api/releases/:id/signing-payload`: exactly what an operator
 * signs for a release at `signedAt`. `message` is the text whose SHA-256
 * digest is signed (fields joined by U+001F); `digestBase64`/`digestHex` are
 * that digest, the bytes an Ed25519 key signs. The signature is then posted to
 * `POST /api/releases/:id/sign` with the same `signedAt`.
 */
export const ReleaseSigningPayloadSchema = z.object({
  releaseId: z.string(),
  manifestHash: z.string(),
  signedAt: z.string(),
  message: z.string(),
  digestHex: z.string().regex(/^[a-f0-9]{64}$/),
  digestBase64: z.string(),
  algorithm: z.literal('ed25519'),
});

/** Inferred type of {@link ReleaseSigningPayloadSchema}. */
export type ReleaseSigningPayload = z.infer<typeof ReleaseSigningPayloadSchema>;
