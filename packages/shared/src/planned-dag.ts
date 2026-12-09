import { z } from 'zod';
import { findGraphErrors } from './dag-graph.js';

/**
 * Size bounds for a planned DAG. A plan is untrusted model output that is
 * persisted and rendered, so every collection and string is capped.
 */
export const PLANNED_DAG_LIMITS = {
  minNodes: 1,
  maxNodes: 7,
  /** Upper bound of edges in a 7-node DAG: n * (n - 1) / 2. */
  maxEdges: 21,
  maxMappingEntries: 20,
  maxCriteria: 5,
  maxCases: 10,
  maxIdLength: 100,
  maxNameLength: 200,
  /** Large enough to echo a maximum-length idea into a fallback node. */
  maxTextLength: 20_000,
  maxMappingLength: 200,
} as const;

const L = PLANNED_DAG_LIMITS;

/** One sub-capability node of a planned DAG. */
export const PlannedDagNodeSchema = z.object({
  id: z.string().min(1).max(L.maxIdLength),
  name: z.string().min(1).max(L.maxNameLength),
  description: z.string().max(L.maxTextLength),
  goal: z.string().min(1).max(L.maxTextLength),
  suggestedPrompt: z.string().max(L.maxTextLength),
});

/** One data-flow edge of a planned DAG. */
export const PlannedDagEdgeSchema = z.object({
  from: z.string().min(1).max(L.maxIdLength),
  to: z.string().min(1).max(L.maxIdLength),
  mapping: z.record(z.string().max(L.maxMappingLength), z.string().max(L.maxMappingLength))
    .refine((m) => Object.keys(m).length <= L.maxMappingEntries, {
      message: `mapping has more than ${L.maxMappingEntries} entries`,
    })
    .default({}),
});

/** One synthetic eval case proposed alongside the plan. */
export const PlannedDagCaseSchema = z.object({ input: z.unknown(), expected: z.unknown() });

/**
 * A complete plan for an idea: goal, acceptance criteria, node graph and a
 * synthetic eval suite. Graph integrity (unique ids, resolvable edges, no
 * self-loops, no cycles) is enforced here so every consumer, server and
 * frontend alike, rejects a malformed plan identically.
 *
 * A plan with `degraded: true` is a single-node stand-in produced because
 * the model output was unusable; `degradedReason` says why.
 */
export const PlannedDagSchema = z.object({
  goal: z.string().min(1).max(L.maxTextLength),
  acceptanceCriteria: z.array(z.string().max(L.maxTextLength)).min(1).max(L.maxCriteria),
  nodes: z.array(PlannedDagNodeSchema).min(L.minNodes).max(L.maxNodes),
  edges: z.array(PlannedDagEdgeSchema).max(L.maxEdges),
  syntheticCases: z.array(PlannedDagCaseSchema).max(L.maxCases),
  passThreshold: z.number().min(0).max(1),
  degraded: z.literal(true).optional(),
  degradedReason: z.string().max(L.maxTextLength).optional(),
}).superRefine((plan, ctx) => {
  for (const message of findGraphErrors(plan.nodes.map((n) => n.id), plan.edges)) {
    ctx.addIssue({ code: 'custom', message, path: ['edges'] });
  }
});

/** A validated {@link PlannedDagSchema} value. */
export type PlannedDag = z.infer<typeof PlannedDagSchema>;
