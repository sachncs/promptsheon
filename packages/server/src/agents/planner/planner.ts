import { Agent, BeforeModelCallEvent, MaxTokensError, StructuredOutputError, type Model } from '@strands-agents/sdk';
import { z } from 'zod';
import {
  PLANNED_DAG_LIMITS,
  PlannedDagEdgeSchema,
  PlannedDagNodeSchema,
  PlannedDagSchema,
  findGraphErrors,
  type AppConfig,
} from '@promptsheon/shared';
import { costCapRefusalOf, type SpendGate } from '../../hardening/cost-caps.js';
import { meteredModelFactory } from '../spend-gated-model.js';
import { PlanValidationError, PlannerUnavailableError } from './errors.js';
import {
  IdeaDecompositionSchema,
  GoalSpecSchema,
  type IdeaInput,
  type PlannedDAG,
} from './types.js';

/** Goal used when there is no idea text to derive one from. */
const EMPTY_IDEA_GOAL = 'Process input';
/**
 * Model calls one stage may spend before it is cancelled. The SDK feeds
 * structured-output validation errors back to the model and retries without
 * limit, so an unbounded stage would burn tokens on a model that never
 * converges: one attempt plus two repair rounds.
 */
const MAX_MODEL_CALLS_PER_STAGE = 3;
/** Longest model-supplied detail echoed into a degraded plan's reason. */
const REASON_DETAIL_MAX = 500;

/**
 * Internal structured output schema for the DAG builder agent. Every check,
 * including the one-node-per-sub-idea rule, lives inside the schema so the
 * SDK returns the exact problem to the model for self-repair instead of the
 * plan degrading after the stage.
 */
function dagStructureSchema(subIdeaIds: string[]) {
  return z.object({
    nodes: z.array(PlannedDagNodeSchema).min(PLANNED_DAG_LIMITS.minNodes).max(PLANNED_DAG_LIMITS.maxNodes),
    edges: z.array(PlannedDagEdgeSchema).max(PLANNED_DAG_LIMITS.maxEdges),
  }).superRefine((dag, ctx) => {
    const mismatch = nodeSetMismatch(dag.nodes.map((n) => n.id), subIdeaIds);
    if (mismatch) ctx.addIssue({ code: 'custom', message: mismatch, path: ['nodes'] });
    for (const message of findGraphErrors(dag.nodes.map((n) => n.id), dag.edges)) {
      ctx.addIssue({ code: 'custom', message, path: ['edges'] });
    }
  });
}

/**
 * Internal structured output schema for the eval synthesizer agent.
 */
const EvalSuiteSchema = z.object({
  syntheticCases: z.array(z.object({
    input: z.unknown(),
    expected: z.unknown(),
  })).min(3).max(PLANNED_DAG_LIMITS.maxCases),
  passThreshold: z.number().min(0).max(1).default(0.7),
});

/**
 * Build the 4 specialised planner agents. Called once per plan() so no
 * conversation history is shared between requests.
 *
 * Each agent is a first-class Strands Agent whose structured-output schema
 * is enforced at the LLM boundary.
 */
function buildPlannerAgents(modelFactory: () => Model): {
  ideaDecomposer: Agent;
  goalExtractor: Agent;
  dagBuilder: Agent;
  evalSynthesizer: Agent;
} {
  return {
    ideaDecomposer: new Agent({
      id: 'ideaDecomposer',
      model: modelFactory(),
      printer: false,
      systemPrompt: `You are an Idea Decomposer. Your job is to take a user's free-form idea and identify the 2-7 distinct sub-ideas that, when combined, will achieve it.

Rules:
- Each sub-idea must be a single, specialised concern (not overlapping with others)
- Sub-ideas should be ordered: think about which must run before which
- Give each sub-idea a stable, lowercase id (e.g. "research", "draft", "review", "publish")
- The "suggestedPrompt" should be a starting system prompt draft for the agent that will handle this sub-idea
- The goalCandidate is a single-sentence first draft — the GoalExtractor will refine it

Output a JSON object matching the requested schema.`,
      structuredOutputSchema: IdeaDecompositionSchema,
    }),
    goalExtractor: new Agent({
      id: 'goalExtractor',
      model: modelFactory(),
      printer: false,
      systemPrompt: `You are a Goal Extractor. Your job is to take a candidate goal and a set of sub-ideas and produce a final, measurable goal plus 1-5 explicit acceptance criteria.

Rules:
- The final "goal" must be testable: a system can mark it achieved or not achieved without ambiguity
- Each acceptance criterion must be observable: you can write a test that returns pass/fail
- Avoid vague words like "good", "nice", "well", "correctly" — be specific
- 1-5 criteria only. If you have more, combine the weakest ones

Output a JSON object matching the requested schema.`,
      structuredOutputSchema: GoalSpecSchema,
    }),
    dagBuilder: new Agent({
      id: 'dagBuilder',
      model: modelFactory(),
      printer: false,
      systemPrompt: `You are a DAG Builder. Given a goal + sub-ideas, produce a directed acyclic graph of sub-capabilities.

Rules:
- One node per sub-idea
- Edges represent data flow: an edge from A to B means A's output feeds into B's input
- Use descriptive mapping: e.g. {"research_output": "draft_input"} — field names are illustrative
- If sub-ideas can run in parallel, do NOT add edges between them (DAG is sparse)
- Output JSON matching the schema.`,
      // The schema depends on the decomposed sub-ideas, so it is passed per invocation.
      structuredOutputSchema: dagStructureSchema([]),
    }),
    evalSynthesizer: new Agent({
      id: 'evalSynthesizer',
      model: modelFactory(),
      printer: false,
      systemPrompt: `You are an Eval Synthesizer. Given a goal + sub-ideas, produce 3-10 synthetic test cases that together prove the goal is achievable.

Each test case has:
- input: a realistic input the user might provide
- expected: what the correct output would look like (in natural language or JSON shape)

Pick passThreshold between 0.5 and 0.9 based on goal complexity:
- 0.5-0.6 for creative / open-ended goals
- 0.7 for typical analytical tasks
- 0.8-0.9 for tightly specified factual tasks

Output JSON matching the schema.`,
      structuredOutputSchema: EvalSuiteSchema,
    }),
  };
}

/** Injectable collaborators of {@link IdeaPlannerAgent}. */
export interface PlannerDeps {
  /** Builds a fresh model for each planner agent; defaults to the configured provider. */
  modelFactory?: () => Model;
  /** Caps and books the planner's model spend; share the process-wide gate. */
  spend?: SpendGate;
}

/** Who a plan is made for; its model spend is billed to `organizationId`. */
export interface PlanContext {
  organizationId?: string;
}

/** Ledger capability planner spend is booked under. */
export const PLANNER_CAPABILITY = 'planner';

/**
 * IdeaPlannerAgent orchestrates 4 specialised agents to decompose a
 * free-form user idea into a complete Manifest DAG (nodes + edges + goal +
 * synthetic eval suite).
 *
 * Agents (in invocation order): ideaDecomposer -> goalExtractor ->
 * dagBuilder -> evalSynthesizer. Each stage's result is read from the SDK's
 * structured output and validated before the next stage runs.
 *
 * Failure contract of plan(): unusable model output yields a single-node
 * plan marked `degraded` with the reason; an unreachable model throws
 * {@link PlannerUnavailableError}; a model call refused by the cost caps
 * throws `CostCapExceededError`.
 */
export class IdeaPlannerAgent {
  private readonly config: AppConfig;
  private readonly deps: PlannerDeps;

  constructor(config: AppConfig, deps: PlannerDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  /**
   * Plan a Manifest DAG from a free-form idea. Returns a PlannedDAG
   * describing the goal, nodes, edges, and synthetic eval suite.
   *
   * @throws PlannerUnavailableError when the model cannot be reached.
   * @throws CostCapExceededError when the cost caps refuse a model call.
   */
  async plan(input: IdeaInput, context: PlanContext = {}): Promise<PlannedDAG> {
    const idea = input.idea.trim();
    if (idea === '') return this.buildDegradedPlan('', 'the idea is empty');
    if (this.config.llm.defaultProvider === 'simulated') {
      return this.buildSimulatedPlan(idea, input.examples);
    }

    const modelFactory = meteredModelFactory({
      config: this.config,
      injected: this.deps.modelFactory,
      spend: this.deps.spend,
      scope: { orgId: context.organizationId, capabilityId: PLANNER_CAPABILITY },
    });
    try {
      return await this.runPipeline(idea, input.constraints, modelFactory);
    } catch (e) {
      const refusal = costCapRefusalOf(e);
      if (refusal) throw refusal;
      if (isUnusableOutput(e)) {
        return this.buildDegradedPlan(idea, `the model output was unusable: ${truncate(describe(e))}`);
      }
      throw new PlannerUnavailableError(`planner model call failed: ${truncate(describe(e))}`, { cause: e });
    }
  }

  private async runPipeline(idea: string, constraints: string[] | undefined, modelFactory: () => Model): Promise<PlannedDAG> {
    const agents = buildPlannerAgents(modelFactory);

    const decomposition = await runStage(
      agents.ideaDecomposer, 'ideaDecomposer', IdeaDecompositionSchema,
      this.decomposerPrompt(idea, constraints),
    );
    const goalSpec = await runStage(
      agents.goalExtractor, 'goalExtractor', GoalSpecSchema,
      this.goalExtractorPrompt(decomposition.goalCandidate, decomposition.subIdeas.map((s) => s.name)),
    );
    const subIdeaIds = decomposition.subIdeas.map((s) => s.id);
    const dag = await runStage(
      agents.dagBuilder, 'dagBuilder', dagStructureSchema(subIdeaIds),
      this.dagBuilderPrompt(goalSpec, decomposition.subIdeas),
    );
    const evalSuite = await runStage(
      agents.evalSynthesizer, 'evalSynthesizer', EvalSuiteSchema,
      this.evalSynthesizerPrompt(goalSpec, dag.nodes),
    );

    const plan = PlannedDagSchema.safeParse({
      goal: goalSpec.goal,
      acceptanceCriteria: goalSpec.acceptanceCriteria,
      nodes: dag.nodes,
      edges: dag.edges,
      syntheticCases: evalSuite.syntheticCases,
      passThreshold: evalSuite.passThreshold,
    });
    if (!plan.success) throw new PlanValidationError(`plan: ${formatIssues(plan.error)}`);
    return plan.data;
  }

  private decomposerPrompt(idea: string, constraints?: string[]): string {
    return `# User idea\n\n${idea}\n\n${
      constraints && constraints.length > 0
        ? `# Constraints\n${constraints.map((c) => `- ${c}`).join('\n')}\n`
        : ''
    }# Task\n\nDecompose this idea into 2-7 sub-ideas. Output JSON matching the schema.`;
  }

  private goalExtractorPrompt(candidateGoal: string, subIdeaNames: string[]): string {
    return `# Candidate goal\n\n${candidateGoal}\n\n# Sub-ideas involved\n\n${subIdeaNames
      .map((n) => `- ${n}`)
      .join('\n')}\n\n# Task\n\nProduce the final measurable goal + 1-5 acceptance criteria. Output JSON matching the schema.`;
  }

  private dagBuilderPrompt(
    goalSpec: { goal: string; acceptanceCriteria: string[] },
    subIdeas: Array<{ id: string; name: string; description: string; suggestedPrompt: string }>,
  ): string {
    return `# Goal\n${goalSpec.goal}\n\n# Sub-ideas\n${subIdeas
      .map((s) => `- ${s.id} (${s.name}): ${s.description}\n  suggestedPrompt: ${s.suggestedPrompt}`)
      .join('\n')}\n\n# Acceptance criteria\n${goalSpec.acceptanceCriteria
      .map((c, i) => `${i + 1}. ${c}`)
      .join('\n')}\n\n# Task\nBuild the DAG (nodes + edges) connecting these sub-ideas. Use exactly one node per sub-idea, with these ids and no others: ${subIdeas
      .map((s) => s.id)
      .join(', ')}. Output JSON matching the schema.`;
  }

  private evalSynthesizerPrompt(
    goalSpec: { goal: string; acceptanceCriteria: string[] },
    nodes: Array<{ id: string; name: string; goal: string }>,
  ): string {
    return `# Goal\n${goalSpec.goal}\n\n# Sub-ideas\n${nodes
      .map((n) => `- ${n.id} (${n.name}): ${n.goal}`)
      .join('\n')}\n\n# Acceptance criteria\n${goalSpec.acceptanceCriteria
      .map((c, i) => `${i + 1}. ${c}`)
      .join('\n')}\n\n# Task\nProduce 3-10 synthetic test cases + passThreshold. Output JSON matching the schema.`;
  }

  private buildDegradedPlan(idea: string, reason: string): PlannedDAG {
    return {
      goal: idea || EMPTY_IDEA_GOAL,
      acceptanceCriteria: ['Produces a non-empty response'],
      nodes: [
        {
          id: 'root',
          name: 'Root',
          description: idea,
          goal: idea || EMPTY_IDEA_GOAL,
          suggestedPrompt: `You handle: ${idea || EMPTY_IDEA_GOAL}`,
        },
      ],
      edges: [],
      syntheticCases: [],
      passThreshold: 0.5,
      degraded: true,
      degradedReason: reason,
    };
  }

  private buildSimulatedPlan(idea: string, exampleInput: IdeaInput['examples']): PlannedDAG {
    const nodes = [
      {
        id: 'understand',
        name: 'Understand',
        description: 'Clarify the request, constraints, and expected outcome.',
        goal: `Understand the request: ${idea}`,
        suggestedPrompt: 'Extract the request, constraints, and success criteria from the input.',
      },
      {
        id: 'execute',
        name: 'Execute',
        description: 'Perform the central task using the structured request.',
        goal: `Execute the work required to achieve: ${idea}`,
        suggestedPrompt: 'Complete the requested work using the clarified requirements.',
      },
      {
        id: 'review',
        name: 'Review',
        description: 'Check the result against the request and acceptance criteria.',
        goal: 'Review the output for completeness, correctness, and constraint compliance.',
        suggestedPrompt: 'Inspect the result, identify gaps, and return a corrected final answer when needed.',
      },
    ];
    const examples = exampleInput?.slice(0, PLANNED_DAG_LIMITS.maxCases) ?? [];
    const syntheticCases = examples.length >= 3
      ? examples
      : [
          ...examples,
          { input: idea, expected: 'A complete response that addresses the request.' },
          { input: `${idea} with explicit constraints`, expected: 'A response that addresses the request and respects constraints.' },
          { input: `Review the result for: ${idea}`, expected: 'A response with identified gaps resolved.' },
        ].slice(0, PLANNED_DAG_LIMITS.maxCases);

    return {
      goal: idea,
      acceptanceCriteria: [
        'The result addresses the requested objective.',
        'The result respects the supplied constraints.',
        'The result is reviewed for completeness before delivery.',
      ],
      nodes,
      edges: [
        { from: 'understand', to: 'execute', mapping: { clarified_request: 'execution_request' } },
        { from: 'execute', to: 'review', mapping: { execution_result: 'review_input' } },
      ],
      syntheticCases,
      passThreshold: 0.7,
    };
  }
}


/** Run one planner stage and return its schema-validated structured output. */
async function runStage<S extends z.ZodType>(
  agent: Agent,
  stage: string,
  schema: S,
  prompt: string,
): Promise<z.output<S>> {
  let modelCalls = 0;
  agent.addHook(BeforeModelCallEvent, (event) => {
    modelCalls += 1;
    if (modelCalls > MAX_MODEL_CALLS_PER_STAGE) event.cancel = true;
  });
  let result;
  try {
    result = await agent.invoke(prompt, { structuredOutputSchema: schema });
  } catch (e) {
    // Raised when the budget above cancels the model call after repeated invalid answers.
    if (e instanceof StructuredOutputError) {
      throw new PlanValidationError(
        `${stage}: no valid structured output after ${MAX_MODEL_CALLS_PER_STAGE} attempts`,
        { cause: e },
      );
    }
    throw e;
  }
  if (result.structuredOutput === undefined) {
    throw new PlanValidationError(`${stage}: the model returned no structured output`);
  }
  const parsed = schema.safeParse(result.structuredOutput);
  if (!parsed.success) throw new PlanValidationError(`${stage}: ${formatIssues(parsed.error)}`);
  return parsed.data;
}

/** Describes how the DAG's node ids differ from the sub-idea ids, or null when they match one to one. */
function nodeSetMismatch(nodeIds: string[], subIdeaIds: string[]): string | null {
  const expected = new Set(subIdeaIds);
  const actual = new Set(nodeIds);
  const missing = [...expected].filter((id) => !actual.has(id));
  const unexpected = [...actual].filter((id) => !expected.has(id));
  if (missing.length === 0 && unexpected.length === 0) return null;
  return `nodes must be exactly one per sub-idea (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`;
}

/** True for failures where the model answered but not usably. */
function isUnusableOutput(error: unknown): boolean {
  return error instanceof PlanValidationError
    || error instanceof StructuredOutputError
    || error instanceof MaxTokensError;
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string): string {
  return text.length > REASON_DETAIL_MAX ? `${text.slice(0, REASON_DETAIL_MAX)}...` : text;
}
