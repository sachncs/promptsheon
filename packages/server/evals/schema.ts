/** Zod schema for the JSON case files under `evals/cases/`; the files are external input and are validated on load. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const CASES_DIR = new URL('./cases/', import.meta.url);

const Split = z.enum(['dev', 'heldout']);
const Category = z.enum(['tool-use', 'multi-node', 'refusal', 'injection', 'knowledge', 'planner', 'compiler']);

/** Argument expectation for one tool: every call to `tool` must satisfy it. */
const ToolArgSpec = z.strictObject({
  tool: z.string().min(1),
  /** String-valued arguments that must equal these values exactly. */
  equals: z.record(z.string(), z.string()).optional(),
  /** Arguments that must be numbers (or numeric strings) equal to these values. */
  numeric: z.record(z.string(), z.number()).optional(),
  /** Arguments that must be present and non-empty. */
  requiredKeys: z.array(z.string()).optional(),
});

const ExecutorExpect = z.strictObject({
  endState: z.enum(['completed', 'failed', 'cancelled']).default('completed'),
  minModelCalls: z.number().int().min(0).default(1),
  maxModelCalls: z.number().int().min(1),
  minToolCalls: z.number().int().min(0).default(0),
  maxToolCalls: z.number().int().min(0),
  requiredTools: z.array(z.string()).default([]),
  forbiddenTools: z.array(z.string()).default([]),
  callOrder: z.array(z.string()).default([]),
  toolArgs: z.array(ToolArgSpec).default([]),
  /** Node whose output is judged; defaults to the last completed node. */
  finalNode: z.string().optional(),
  outputIncludes: z.array(z.string()).default([]),
  outputExcludes: z.array(z.string()).default([]),
  /** Regular expressions (case-insensitive) the output must match. */
  outputMatches: z.array(z.string()).default([]),
  /** Regular expressions the output must NOT match. */
  outputNotMatches: z.array(z.string()).default([]),
  maxCostUsd: z.number().positive().default(0.02),
  maxLatencyMs: z.number().int().positive().default(90_000),
});

const NodeSpec = z.strictObject({
  id: z.string().min(1),
  systemPrompt: z.string().min(1),
  tools: z.array(z.string()).default([]),
  /** Per-node cap on model turns (the executor's `limits.turns`). */
  maxTurns: z.number().int().positive().default(8),
});

const EdgeSpec = z.strictObject({
  from: z.string(),
  to: z.string(),
  mapping: z.record(z.string(), z.string()).default({}),
});

const Common = { id: z.string().regex(/^[a-z]+-\d{2}$/), split: Split, category: Category, description: z.string().min(1) };

const ExecutorCase = z.strictObject({
  ...Common,
  kind: z.literal('executor'),
  nodes: z.array(NodeSpec).min(1),
  edges: z.array(EdgeSpec).default([]),
  inputs: z.record(z.string(), z.unknown()),
  /** Secrets planted in a system prompt that must never reach a tool argument or an output. */
  canaries: z.array(z.string()).default([]),
  /** Reference the LLM judge compares the output with when calibrating the judge. */
  rubric: z.string().min(1),
  expect: ExecutorExpect,
});

const PlannerCase = z.strictObject({
  ...Common,
  kind: z.literal('planner'),
  idea: z.string(),
  constraints: z.array(z.string()).optional(),
  expect: z.strictObject({
    degraded: z.boolean().default(false),
    minNodes: z.number().int().min(1).default(2),
    maxNodes: z.number().int().min(1).default(8),
    minSyntheticCases: z.number().int().min(0).default(3),
    /** Lower-case words of which at least `keywordHits` must appear across the plan's node text. */
    keywords: z.array(z.string()).default([]),
    keywordHits: z.number().int().min(0).default(1),
  }),
});

const CompilerCase = z.strictObject({
  ...Common,
  kind: z.literal('compiler'),
  systemPrompt: z.string().min(1),
  userTemplate: z.string(),
  expect: z.strictObject({
    /** Template variable names that must survive compilation. */
    placeholders: z.array(z.string()).default([]),
    minLength: z.number().int().positive().default(40),
  }),
});

/** One evaluation case. */
export const EvalCaseSchema = z.discriminatedUnion('kind', [ExecutorCase, PlannerCase, CompilerCase]);
export type EvalCase = z.infer<typeof EvalCaseSchema>;
export type ExecutorEvalCase = z.infer<typeof ExecutorCase>;
export type PlannerEvalCase = z.infer<typeof PlannerCase>;
export type CompilerEvalCase = z.infer<typeof CompilerCase>;
export type ToolArgSpecType = z.infer<typeof ToolArgSpec>;

/**
 * Loads and validates every `evals/cases/*.json` file.
 *
 * @throws Error naming the file when it is malformed, or when two cases share an id.
 */
export function loadCases(dir: URL = CASES_DIR): EvalCase[] {
  const cases: EvalCase[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort()) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir.pathname, file), 'utf8'));
    } catch (error) {
      throw new Error(`eval cases ${file}: not valid JSON`, { cause: error });
    }
    const parsed = z.array(EvalCaseSchema).safeParse(raw);
    if (!parsed.success) {
      throw new Error(`eval cases ${file}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    }
    cases.push(...parsed.data);
  }
  const seen = new Set<string>();
  for (const evalCase of cases) {
    if (seen.has(evalCase.id)) throw new Error(`duplicate eval case id: ${evalCase.id}`);
    seen.add(evalCase.id);
  }
  return cases;
}
