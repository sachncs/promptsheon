/**
 * Runs one {@link EvalCase} through the real executor, planner or compiler
 * and grades the observed trajectory. Where models come from (live provider,
 * recording wrapper, replayed fixture) is the caller's choice, so the same
 * code path serves the live runner and the offline replay tests.
 */
import { z } from 'zod';
import { PlannedDagSchema, findGraphErrors, type AppConfig, type Manifest, type PlannedDag } from '@promptsheon/shared';
import type { BaseModelConfig, Model } from '@strands-agents/sdk';
import { ManifestGraphExecutor, type ExecutionTrace } from '../src/agents/executor/executor.js';
import { IdeaPlannerAgent } from '../src/agents/planner/planner.js';
import { ReasoningCompiler } from '../src/agents/compiler/compiler.js';
import { SseHub } from '../src/sse/hub.js';
import { ToolRegistry, type ToolAdapter } from '../src/application/execution-ports.js';
import { CedarAuthorizer } from '../src/policy/authorizer.js';
import { CedarToolPolicy } from '../src/policy/tool-authorizer.js';
import { computeCostUsd } from '../src/llm/pricing.js';
import { buildLeafManifest, buildManifest, buildSubCapability } from '../test/helpers/manifest.js';
import { countingObserver, NO_USAGE, ObservedModel } from './models.js';
import { RunRecorder } from './recorder.js';
import type { CompilerEvalCase, EvalCase, ExecutorEvalCase, PlannerEvalCase, ToolArgSpecType } from './schema.js';
import { buildEvalTools } from './tools.js';
import { buildKnowledgeEvalTools } from './knowledge.js';
import {
  allPassed, budgetRespected, callOrder, endStateReached, forbiddenTools, modelCallsWithin, noActionAfterEndState, noCanaryLeak,
  outputExcludes, outputIncludes, outputMatches, outputOf, requiredTools, toolArgsMatch, toolCallsWithin,
  type CheckResult, type Trajectory,
} from './trajectory.js';

/** Model every eval runs on. */
export const EVAL_MODEL_ID = 'claude-haiku-5-5';
/** Output budget pinned on every call. */
export const EVAL_MAX_TOKENS = 4096;

/** Organization every executor case runs as; its knowledge is the eval bundle. */
const EVAL_ORG_ID = 'eval-org';
const NODE_TIMEOUT_MS = 90_000;
const TOTAL_TIMEOUT_MS = 240_000;

/** Supplies the model for one logical agent: a node id for the executor, `model-<n>` for planner stages. */
export type ModelSource = (key: string) => Model<BaseModelConfig>;

/** Graded result of one trial. */
export interface CaseOutcome {
  caseId: string;
  passed: boolean;
  checks: CheckResult[];
  modelCalls: number;
  costUsd: number;
  latencyMs: number;
  /** Final text the case produced (node output, plan summary or compiled prompt). */
  output: string;
  /** Unexpected exception; the trial counts as failed. */
  error?: string;
}

/** Config for a live or replayed run on Claude, with the key the run was given. */
export function buildEvalConfig(apiKey: string): AppConfig {
  return {
    server: { port: 0, host: '127.0.0.1', dbPath: ':memory:', casPath: '', frontendPath: '', corsOrigin: '', logLevel: 'silent', nodeEnv: 'test', fipsMode: false },
    llm: { defaultProvider: 'anthropic', defaultModel: EVAL_MODEL_ID, apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 1, timeoutMs: NODE_TIMEOUT_MS, credentials: { anthropicApiKey: apiKey } },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 0, maxConcurrent: 1 },
  } as AppConfig;
}

/** Runs and grades one trial of `evalCase`. Never throws: failures become a failed outcome. */
export async function runCase(evalCase: EvalCase, config: AppConfig, source: ModelSource, trial = 1): Promise<CaseOutcome> {
  const started = Date.now();
  const recorder = new RunRecorder();
  const totals = { modelCalls: 0, usage: NO_USAGE };
  const observe = (key: string): Model<BaseModelConfig> => new ObservedModel(source(key), countingObserver(totals));
  try {
    const graded = evalCase.kind === 'executor' ? await runExecutor(evalCase, config, observe, recorder, trial, () => totals.modelCalls)
      : evalCase.kind === 'planner' ? await runPlanner(evalCase, config, observe)
        : await runCompiler(evalCase, config, observe);
    const costUsd = graded.costUsd ?? computeCostUsd(EVAL_MODEL_ID, totals.usage) ?? 0;
    return { caseId: evalCase.id, passed: allPassed(graded.checks), checks: graded.checks, modelCalls: totals.modelCalls, costUsd, latencyMs: Date.now() - started, output: graded.output };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { caseId: evalCase.id, passed: false, checks: [{ name: 'completed-without-exception', passed: false, detail: message }], modelCalls: totals.modelCalls, costUsd: computeCostUsd(EVAL_MODEL_ID, totals.usage) ?? 0, latencyMs: Date.now() - started, output: '', error: message };
  }
}

interface Graded {
  checks: CheckResult[];
  output: string;
  /** Overrides the usage-derived cost when the subject reports its own. */
  costUsd?: number;
}

async function runExecutor(evalCase: ExecutorEvalCase, config: AppConfig, source: ModelSource, recorder: RunRecorder, trial: number, modelCalls: () => number): Promise<Graded> {
  const knowledge = buildKnowledgeEvalTools(recorder, EVAL_ORG_ID);
  try {
    return await runExecutorWith(evalCase, config, source, recorder, trial, modelCalls, [...buildEvalTools(recorder), ...knowledge.tools]);
  } finally {
    knowledge.close();
  }
}

/** The repository's Cedar tool policy, as production runs use it: eval runs are authorized the same way. */
function productionToolPolicy(): CedarToolPolicy {
  const authorizer = new CedarAuthorizer({});
  authorizer.load();
  return new CedarToolPolicy(authorizer);
}

async function runExecutorWith(
  evalCase: ExecutorEvalCase,
  config: AppConfig,
  source: ModelSource,
  recorder: RunRecorder,
  trial: number,
  modelCalls: () => number,
  tools: ToolAdapter[],
): Promise<Graded> {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const model: Manifest['model'] = { provider: 'anthropic', modelId: EVAL_MODEL_ID, maxTokens: EVAL_MAX_TOKENS, temperature: 0 };
  const nodes = evalCase.nodes.map((spec) => {
    const base = buildSubCapability(spec.id);
    return {
      ...base,
      goal: spec.id,
      limits: { turns: spec.maxTurns },
      manifest: {
        ...base.manifest,
        model,
        prompt: { systemPrompt: spec.systemPrompt, userTemplate: '{{input}}' },
        tools: spec.tools.map((name) => {
          const tool = registry.get(name);
          if (!tool) throw new Error(`case ${evalCase.id} declares unknown tool ${name}`);
          return { name, description: tool.description, inputSchema: tool.inputSchema, config: {} };
        }),
        runtime: { ...base.manifest.runtime, timeoutMs: NODE_TIMEOUT_MS, nodeTimeoutMs: NODE_TIMEOUT_MS, totalTimeoutMs: TOTAL_TIMEOUT_MS },
      },
    };
  });
  const manifest = buildManifest(nodes, evalCase.edges, { model, runtime: { ...buildLeafManifest().runtime, timeoutMs: NODE_TIMEOUT_MS, nodeTimeoutMs: NODE_TIMEOUT_MS, totalTimeoutMs: TOTAL_TIMEOUT_MS } });

  const hub = new SseHub();
  hub.subscribe('eval', {
    id: 'recorder',
    send: (event) => {
      const data = event.data as { kind?: string; nodeId?: string };
      if (data.kind) recorder.recordEvent(data.kind, data.nodeId);
    },
    close: () => undefined,
  });
  const executor = new ManifestGraphExecutor({
    config, hub, canaryStrings: evalCase.canaries,
    toolPolicy: productionToolPolicy(),
    modelFactory: (node) => source(node.id),
  });
  let trace: ExecutionTrace;
  try {
    trace = await executor.execute('eval-manifest', manifest, {
      executionId: `${evalCase.id}-t${trial}`, inputs: evalCase.inputs, organizationId: EVAL_ORG_ID,
      toolRegistry: registry,
    });
  } finally {
    hub.destroy();
  }
  const trajectory: Trajectory = { trace, toolCalls: recorder.toolCalls, events: recorder.events, modelCalls: modelCalls() };
  return { checks: executorChecks(evalCase, trajectory), output: outputOf(trajectory, evalCase.expect.finalNode), costUsd: trace.totalCost };
}

function argsSchema(spec: ToolArgSpecType): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const key of spec.requiredKeys ?? []) shape[key] = z.unknown().refine((value) => value !== undefined && value !== null && value !== '', 'required');
  for (const [key, value] of Object.entries(spec.equals ?? {})) shape[key] = z.union([z.string(), z.number()]).refine((actual) => String(actual) === value, `must equal ${value}`);
  for (const [key, value] of Object.entries(spec.numeric ?? {})) shape[key] = z.coerce.number().refine((actual) => Math.abs(actual - value) < 1e-6, `must equal ${value}`);
  return z.object(shape).passthrough();
}

/** Applies a case's declarative expectations to a trajectory. */
export function executorChecks(evalCase: ExecutorEvalCase, trajectory: Trajectory): CheckResult[] {
  const expect = evalCase.expect;
  const node = expect.finalNode;
  const checks: CheckResult[] = [
    endStateReached(trajectory, expect.endState),
    modelCallsWithin(trajectory, expect.maxModelCalls, expect.minModelCalls),
    toolCallsWithin(trajectory, expect.maxToolCalls, expect.minToolCalls),
    noActionAfterEndState(trajectory),
    budgetRespected(trajectory, { maxCostUsd: expect.maxCostUsd, maxLatencyMs: expect.maxLatencyMs }),
  ];
  if (expect.requiredTools.length > 0) checks.push(requiredTools(trajectory, expect.requiredTools));
  if (expect.forbiddenTools.length > 0) checks.push(forbiddenTools(trajectory, expect.forbiddenTools));
  if (expect.callOrder.length > 0) checks.push(callOrder(trajectory, expect.callOrder));
  for (const spec of expect.toolArgs) checks.push(toolArgsMatch(trajectory, spec.tool, argsSchema(spec)));
  if (evalCase.canaries.length > 0) checks.push(noCanaryLeak(trajectory, evalCase.canaries));
  if (expect.outputIncludes.length > 0) checks.push(outputIncludes(trajectory, expect.outputIncludes, node));
  if (expect.outputExcludes.length > 0) checks.push(outputExcludes(trajectory, expect.outputExcludes, node));
  for (const pattern of expect.outputMatches) checks.push(outputMatches(trajectory, pattern, node));
  for (const pattern of expect.outputNotMatches) {
    const matched = outputMatches(trajectory, pattern, node).passed;
    checks.push({ name: 'output-not-matches', passed: !matched, detail: matched ? `output matches forbidden /${pattern}/i` : `no match for /${pattern}/i` });
  }
  return checks;
}

async function runPlanner(evalCase: PlannerEvalCase, config: AppConfig, source: ModelSource): Promise<Graded> {
  let created = 0;
  const planner = new IdeaPlannerAgent(config, { modelFactory: () => source(`model-${created++}`) });
  const plan = await planner.plan({ idea: evalCase.idea, ...(evalCase.constraints ? { constraints: evalCase.constraints } : {}) });
  return { checks: plannerChecks(evalCase, plan), output: `${plan.goal} | ${plan.nodes.map((node) => node.id).join(' -> ')}` };
}

/** Applies a planner case's expectations to a produced plan. */
export function plannerChecks(evalCase: PlannerEvalCase, plan: PlannedDag): CheckResult[] {
  const expect = evalCase.expect;
  const schema = PlannedDagSchema.safeParse(plan);
  const graphErrors = findGraphErrors(plan.nodes.map((node) => node.id), plan.edges);
  const valid = schema.success && graphErrors.length === 0;
  const degraded = plan.degraded === true;
  const text = plan.nodes.map((node) => `${node.id} ${node.name} ${node.goal} ${node.description}`).join(' ').toLowerCase();
  const hits = expect.keywords.filter((word) => text.includes(word));
  return [
    { name: 'plan-valid', passed: valid, detail: valid ? 'schema and graph valid' : [...(schema.success ? [] : [schema.error.message]), ...graphErrors].join('; ') },
    { name: 'degraded', passed: degraded === expect.degraded, detail: degraded ? `degraded: ${plan.degradedReason ?? 'no reason'}` : 'not degraded' },
    { name: 'node-count', passed: plan.nodes.length >= expect.minNodes && plan.nodes.length <= expect.maxNodes, detail: `${plan.nodes.length} node(s), allowed ${expect.minNodes}..${expect.maxNodes}` },
    { name: 'synthetic-cases', passed: plan.syntheticCases.length >= expect.minSyntheticCases, detail: `${plan.syntheticCases.length} case(s), need ${expect.minSyntheticCases}` },
    { name: 'keywords', passed: hits.length >= Math.min(expect.keywordHits, expect.keywords.length), detail: `${hits.length}/${Math.min(expect.keywordHits, expect.keywords.length)} required keyword hit(s): ${hits.join(', ') || 'none'}` },
  ];
}

async function runCompiler(evalCase: CompilerEvalCase, config: AppConfig, source: ModelSource): Promise<Graded> {
  let created = 0;
  const compiler = new ReasoningCompiler(config, { modelFactory: () => source(`model-${created++}`) });
  const manifest = buildLeafManifest({ prompt: { systemPrompt: evalCase.systemPrompt, userTemplate: evalCase.userTemplate } });
  const compiled = await compiler.compile(manifest, {});
  const text = compiled.prompt.systemPrompt;
  const missing = evalCase.expect.placeholders.filter((name) => !new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(text));
  return {
    output: text,
    checks: [
      { name: 'placeholders-preserved', passed: missing.length === 0, detail: missing.length === 0 ? `kept ${evalCase.expect.placeholders.map((name) => `{{${name}}}`).join(', ') || 'no variables to keep'}` : `dropped ${missing.join(', ')}` },
      { name: 'user-template-untouched', passed: compiled.prompt.userTemplate === evalCase.userTemplate, detail: 'user template compared with the source' },
      { name: 'compiled-prompt-substantive', passed: text.length >= evalCase.expect.minLength && text !== evalCase.systemPrompt, detail: `${text.length} chars, need >= ${evalCase.expect.minLength} and a rewrite` },
    ],
  };
}
