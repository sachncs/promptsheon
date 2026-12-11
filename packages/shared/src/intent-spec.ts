import { z } from 'zod';
import { canonicalSha256 } from './canonical-json.js';

/** The schema version encoded into every intent spec. */
export const INTENT_SPEC_VERSION = '1.0' as const;

const Text = (max: number) => z.string().trim().min(1).max(max);
/** Stable identifier of an item within one spec, referenced by evals and corrections. */
const ItemId = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'use lower-case letters, digits and hyphens');

/** Who the agent serves and what they need from it. */
const UserSchema = z.strictObject({
  role: Text(200),
  need: Text(2_000),
});

/** One thing the agent is given or produces. */
const ChannelSchema = z.strictObject({
  name: Text(200),
  description: Text(2_000),
  format: z.string().trim().max(500).default(''),
});

/** An acceptance criterion in Given/When/Then form. */
const CriterionSchema = z.strictObject({
  id: ItemId,
  given: Text(2_000),
  when: Text(2_000),
  then: Text(2_000),
});

/** A permission the agent needs, which becomes a grant request when it is built. */
const PermissionSchema = z.strictObject({
  resource: Text(500),
  access: z.enum(['read', 'write', 'execute']),
  reason: Text(2_000),
});

/** How much an answer about an assumption would change what gets built. */
export const IntentImpactSchema = z.enum(['high', 'medium', 'low']);
/** How much an answer about an assumption would change what gets built. */
export type IntentImpact = z.infer<typeof IntentImpactSchema>;

/** Something the request implies but does not say, until the user confirms or rejects it. */
const AssumptionSchema = z.strictObject({
  id: ItemId,
  statement: Text(2_000),
  impact: IntentImpactSchema,
  status: z.enum(['open', 'confirmed', 'rejected']).default('open'),
});

/** The kind of situation an example covers. */
export const IntentExampleKindSchema = z.enum(['typical', 'edge', 'refusal']);

/**
 * A concrete input with the output the agent should give. The user confirms
 * the spec by accepting, rejecting or correcting examples; a correction
 * replaces the expected output.
 */
const ExampleSchema = z.strictObject({
  id: ItemId,
  kind: IntentExampleKindSchema,
  input: Text(20_000),
  expectedOutput: Text(20_000),
  status: z.enum(['proposed', 'accepted', 'rejected', 'corrected']).default('proposed'),
  correction: z.string().trim().max(20_000).default(''),
}).refine((example) => (example.status === 'corrected') === (example.correction.length > 0), {
  message: 'a corrected example carries its correction, and only a corrected one does',
  path: ['correction'],
});

/** How far the agent may act without a person approving each step. */
export const IntentAutonomySchema = z.enum(['suggest', 'act-with-approval', 'autonomous']);

/**
 * What the user wants an agent to do, in a form both people and the builder
 * can check: the goal, who it serves, what goes in and out, Given/When/Then
 * criteria, what it must not do, the permissions it needs, examples, budget
 * and how far it may act alone. Item ids are unique within their list.
 *
 * The spec is content-addressed ({@link hashIntentSpec}); every change, an
 * accepted example included, makes a new version.
 */
export const IntentSpecSchema = z.strictObject({
  schemaVersion: z.literal(INTENT_SPEC_VERSION).default(INTENT_SPEC_VERSION),
  goal: Text(4_000),
  users: z.array(UserSchema).max(32).default([]),
  inputs: z.array(ChannelSchema).max(64).default([]),
  outputs: z.array(ChannelSchema).max(64).default([]),
  criteria: z.array(CriterionSchema).max(128).default([]),
  nonGoals: z.array(Text(2_000)).max(64).default([]),
  constraints: z.array(Text(2_000)).max(64).default([]),
  requiredData: z.array(Text(500)).max(64).default([]),
  permissions: z.array(PermissionSchema).max(64).default([]),
  assumptions: z.array(AssumptionSchema).max(128).default([]),
  examples: z.array(ExampleSchema).max(128).default([]),
  budget: z.strictObject({
    maxCostUsdPerRun: z.number().finite().positive().max(1_000),
    maxLatencyMs: z.number().int().positive().max(3_600_000).optional(),
  }),
  autonomy: IntentAutonomySchema.default('suggest'),
}).superRefine((spec, ctx) => {
  for (const list of ['criteria', 'assumptions', 'examples'] as const) {
    const seen = new Set<string>();
    spec[list].forEach((item, index) => {
      if (seen.has(item.id)) ctx.addIssue({ code: 'custom', message: `duplicate id "${item.id}"`, path: [list, index, 'id'] });
      seen.add(item.id);
    });
  }
});

/** A validated intent spec inferred from {@link IntentSpecSchema}. */
export type IntentSpec = z.infer<typeof IntentSpecSchema>;
/** An intent spec as written, before defaults are applied. */
export type IntentSpecInput = z.input<typeof IntentSpecSchema>;

/** The SHA-256 content address of an intent spec, over its canonical JSON after defaults. */
export function hashIntentSpec(spec: IntentSpecInput): string {
  return canonicalSha256(IntentSpecSchema.parse(spec));
}

/** One reason an intent spec is not yet confirmed. */
export type IntentConfirmationGap =
  | { kind: 'open-assumption'; id: string; impact: IntentImpact }
  | { kind: 'unreviewed-example'; id: string }
  | { kind: 'no-accepted-example' }
  | { kind: 'no-criteria' };

/**
 * What still stands between a spec and a build: open high- or medium-impact
 * assumptions, examples the user has not reviewed, no accepted or corrected
 * example, or no acceptance criteria. Empty when the spec is confirmed.
 * Low-impact assumptions do not block, since by definition their answer
 * would not change the build.
 */
export function confirmationGaps(spec: IntentSpec): IntentConfirmationGap[] {
  const gaps: IntentConfirmationGap[] = [];
  for (const assumption of spec.assumptions) {
    if (assumption.status === 'open' && assumption.impact !== 'low') {
      gaps.push({ kind: 'open-assumption', id: assumption.id, impact: assumption.impact });
    }
  }
  for (const example of spec.examples) {
    if (example.status === 'proposed') gaps.push({ kind: 'unreviewed-example', id: example.id });
  }
  if (!spec.examples.some((example) => example.status === 'accepted' || example.status === 'corrected')) {
    gaps.push({ kind: 'no-accepted-example' });
  }
  if (spec.criteria.length === 0) gaps.push({ kind: 'no-criteria' });
  return gaps;
}
