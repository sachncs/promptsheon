import { z } from 'zod';
import { findGraphErrors } from './dag-graph.js';
import { PLANNED_DAG_LIMITS, PlannedDagEdgeSchema, PlannedDagNodeSchema } from './planned-dag.js';
import type { IntentSpec } from './intent-spec.js';
import { IntentSettingsSchema } from './intent-settings.js';

/** A test case taken from an example the user accepted or corrected. */
export const IntentCaseSchema = z.strictObject({
  /** The example it came from, so a result traces back to what the user agreed. */
  exampleId: z.string().min(1).max(64),
  kind: z.enum(['typical', 'edge', 'refusal']),
  input: z.string().min(1).max(20_000),
  expected: z.string().min(1).max(20_000),
});
/** A test case taken from a confirmed example. */
export type IntentCase = z.infer<typeof IntentCaseSchema>;

/** Access an agent needs, requested when it is built and granted by a person. */
export const GrantRequestSchema = z.strictObject({
  resource: z.string().min(1).max(500),
  access: z.enum(['read', 'write', 'execute']),
  reason: z.string().min(1).max(2_000),
});

/**
 * The plan for building what a confirmed intent asks for, tied to the exact
 * intent version it came from.
 *
 * - `nodes` and `edges`: the agents and how data flows between them. One
 *   agent is a complete answer; every further agent carries `splitReasons`.
 * - `devCases`: confirmed examples the builder may look at while building.
 * - `sealedCases`: confirmed examples held back to test the result; the
 *   builder never sees them, so passing them is evidence, not memorisation.
 * - `grantRequests`: the intent's permissions, to be granted by a person.
 * - `settings`: values the agent needs on every run (see `settingsFromIntent`),
 *   asked for once when the plan is built. Absent when the intent declares
 *   none, so a plan without settings reads as it did before they existed.
 */
export const IntentPlanSchema = z.strictObject({
  intentId: z.string().min(1),
  intentSeq: z.number().int().min(1),
  intentHash: z.string().length(64),
  nodes: z.array(PlannedDagNodeSchema).min(1).max(PLANNED_DAG_LIMITS.maxNodes),
  edges: z.array(PlannedDagEdgeSchema).max(PLANNED_DAG_LIMITS.maxEdges),
  /** Why each agent beyond the first is a separate agent, keyed by node id. */
  splitReasons: z.record(z.string(), z.string().min(1).max(2_000)),
  devCases: z.array(IntentCaseSchema),
  sealedCases: z.array(IntentCaseSchema),
  grantRequests: z.array(GrantRequestSchema),
  settings: IntentSettingsSchema.optional(),
}).superRefine((plan, ctx) => {
  for (const message of findGraphErrors(plan.nodes.map((node) => node.id), plan.edges)) {
    ctx.addIssue({ code: 'custom', message, path: ['edges'] });
  }
  const ids = new Set(plan.nodes.map((node) => node.id));
  for (const id of Object.keys(plan.splitReasons)) {
    if (!ids.has(id)) ctx.addIssue({ code: 'custom', message: `split reason for unknown node ${id}`, path: ['splitReasons', id] });
  }
  if (Object.keys(plan.splitReasons).length !== plan.nodes.length - 1) {
    ctx.addIssue({ code: 'custom', message: 'every agent beyond the first needs a reason to be separate', path: ['splitReasons'] });
  }
  const dev = new Set(plan.devCases.map((testCase) => testCase.exampleId));
  for (const sealed of plan.sealedCases) {
    if (dev.has(sealed.exampleId)) ctx.addIssue({ code: 'custom', message: `example ${sealed.exampleId} is both a dev and a sealed case`, path: ['sealedCases'] });
  }
});
/** A validated {@link IntentPlanSchema} value. */
export type IntentPlan = z.infer<typeof IntentPlanSchema>;

/** Every SEALED_EVERY-th confirmed example, in id order, is sealed for testing. */
const SEALED_EVERY = 3;

/**
 * Turn an intent's confirmed examples into test cases: accepted examples keep
 * their expected output, corrected ones use the correction, and rejected or
 * unreviewed ones are left out. Every third case in id order is sealed (at
 * least one once there are two), so the split is the same every time the same
 * intent is planned.
 */
export function casesFromIntent(spec: IntentSpec): { devCases: IntentCase[]; sealedCases: IntentCase[] } {
  const confirmed = spec.examples
    .filter((example) => example.status === 'accepted' || example.status === 'corrected')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((example): IntentCase => ({
      exampleId: example.id,
      kind: example.kind,
      input: example.input,
      expected: example.status === 'corrected' ? example.correction : example.expectedOutput,
    }));
  const sealed = new Set(confirmed.filter((_, index) => index % SEALED_EVERY === SEALED_EVERY - 1).map((testCase) => testCase.exampleId));
  const last = confirmed.at(-1);
  if (sealed.size === 0 && confirmed.length >= 2 && last) sealed.add(last.exampleId);
  return {
    devCases: confirmed.filter((testCase) => !sealed.has(testCase.exampleId)),
    sealedCases: confirmed.filter((testCase) => sealed.has(testCase.exampleId)),
  };
}
