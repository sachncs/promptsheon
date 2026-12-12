import { z } from 'zod';
import type { StructuredTransport } from '../../evaluation/judge.js';
import { clipText, type FailureExample, type FailureMode } from './failure-miner.js';

/** Most cases the augmenter writes for one failure mode. */
export const MAX_CASES_PER_MODE = 5;
/** Most of a mode's failures shown to the augmenter as examples. */
const MAX_EXAMPLES = 5;
/** Longest input text and expected behaviour a written case may carry. */
const MAX_CASE_CHARS = 2000;
/**
 * Share of words two inputs may have in common before one counts as a copy
 * of the other. High enough that a case on the same topic is still new.
 */
export const NEAR_DUPLICATE_SIMILARITY = 0.8;

/** An evaluation case the augmenter wrote: inputs for the agent and the behaviour expected of it. */
export interface AugmentedCase {
  inputs: Record<string, string | number | boolean>;
  expected: string;
}

/** Cases written for one failure mode, and how many were dropped as invalid or as copies. */
export interface Augmentation {
  cases: AugmentedCase[];
  dropped: number;
}

const INSTRUCTION = [
  'You write evaluation cases for an AI agent. You are given one way the agent fails, with a hypothesis of why, and examples of real failures.',
  'Write new cases that would catch this failure: each gives inputs in the same shape as the examples\' inputs, and states in one or two sentences the behaviour expected of a correct agent.',
  'Vary the cases; do not copy or lightly reword the examples.',
].join(' ');

const CasesSchema = z.object({
  cases: z.array(z.object({
    inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).describe('The inputs given to the agent, with the same field names as the examples.'),
    expected: z.string().describe('The behaviour a correct agent shows on these inputs.'),
  })),
});

/** The words of an input, lowercased, from its field values when it is a JSON object. */
function wordsOf(input: string | Record<string, unknown>): Set<string> {
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      value = input;
    }
  }
  const text = value !== null && typeof value === 'object'
    ? Object.keys(value).sort().map((key) => String((value as Record<string, unknown>)[key])).join(' ')
    : String(value);
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== ''));
}

/** Jaccard similarity of two word sets; two empty sets are identical. */
function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * The augmenter: Claude writes new evaluation cases that would catch one
 * failure mode. A goldfish: it sees only the mode and a few of its clipped
 * failures. It is never shown the forbidden inputs (sealed or held-out
 * cases, and cases already in the datasets): its cases are checked against
 * them here, and one that copies or nearly copies any of them, an example,
 * or another case it wrote is dropped. So is a case with no inputs or with
 * text over the size limit.
 */
export class Augmenter {
  constructor(private readonly transport: StructuredTransport) {}

  /**
   * Writes up to `k` (at most {@link MAX_CASES_PER_MODE}) cases for `mode`.
   *
   * @param examples - failures of the mode; only those it names are shown
   * @param forbiddenInputs - inputs, as stored, that no written case may copy
   */
  async augment(mode: FailureMode, examples: readonly FailureExample[], k: number, forbiddenInputs: readonly string[]): Promise<Augmentation> {
    const limit = Math.max(0, Math.min(Math.floor(k), MAX_CASES_PER_MODE));
    if (limit === 0) return { cases: [], dropped: 0 };
    const members = new Set(mode.memberIds);
    const shown = examples.filter((example) => members.has(example.id)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, MAX_EXAMPLES);
    const payload = JSON.stringify({
      failureMode: { name: mode.name, hypothesis: mode.hypothesis },
      examples: shown.map((example) => ({
        input: clipText(example.input),
        output: clipText(example.output),
        ...(example.expected === null ? {} : { expected: clipText(example.expected) }),
        whyItFailed: clipText(example.reason),
      })),
      casesWanted: limit,
    });
    const reply = await this.transport(INSTRUCTION, payload, CasesSchema);

    const taken = [...forbiddenInputs, ...shown.map((example) => example.input)].map(wordsOf);
    const cases: AugmentedCase[] = [];
    let dropped = 0;
    for (const written of reply.cases) {
      const expected = written.expected.trim();
      const size = JSON.stringify(written.inputs).length;
      const words = wordsOf(written.inputs);
      const invalid = cases.length >= limit || expected === '' || expected.length > MAX_CASE_CHARS || size > MAX_CASE_CHARS || words.size === 0;
      if (invalid || taken.some((other) => similarity(words, other) >= NEAR_DUPLICATE_SIMILARITY)) {
        dropped += 1;
        continue;
      }
      taken.push(words);
      cases.push({ inputs: written.inputs, expected });
    }
    return { cases, dropped };
  }
}
