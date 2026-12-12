import { z } from 'zod';
import type { StructuredTransport } from '../../evaluation/judge.js';

/** Capability the observer agents' spend is billed under. */
export const OBSERVER_CAPABILITY = 'observer';
/** Largest reply an observer agent may write. */
export const OBSERVER_MAX_TOKENS = 4096;
/** Failures one mining call groups, so one reply stays well within its budget. */
export const FAILURES_PER_CALL = 20;
/** Most failure modes kept from one mining pass, the largest first. */
export const MAX_FAILURE_MODES = 5;
/** Longest slice of any one text of a failure the miner is shown. */
const MAX_FIELD_CHARS = 600;
/** Longest mode name and hypothesis kept. */
const MAX_NAME_CHARS = 80;
const MAX_HYPOTHESIS_CHARS = 240;

/** One failing example the miner groups: what went in, what came out, and why it failed. */
export interface FailureExample {
  id: string;
  input: string;
  output: string;
  expected: string | null;
  reason: string;
}

/** A named way a capability fails, with the failures that show it and a guess at why. */
export interface FailureMode {
  name: string;
  /** One line: why the capability fails this way. */
  hypothesis: string;
  /** Ids of the failures that show this mode, sorted. */
  memberIds: string[];
}

/** What a mining pass found, and how many of the miner's proposed modes were unusable. */
export interface MinedFailures {
  modes: FailureMode[];
  rejected: number;
}

const INSTRUCTION = [
  'You analyse failures of one AI agent. Each failure shows the input it got, what it answered, what was expected when known, and why the answer failed.',
  `Group the failures into at most ${MAX_FAILURE_MODES} failure modes: failures that went wrong the same way. Name each mode in a few words and give a one-line hypothesis of why the agent fails that way.`,
  'List the ids of the failures in each mode, using only ids that appear in the input. A failure that fits no mode may be left out. Do not invent failures.',
].join(' ');

const MinedSchema = z.object({
  modes: z.array(z.object({
    name: z.string().describe('A short name for the failure mode.'),
    hypothesis: z.string().describe('One line: why the agent fails this way.'),
    memberIds: z.array(z.string()).describe('Ids of the failures that show this mode, taken from the input.'),
  })),
});

/** Clips a text to the miner's per-field limit. */
export function clipText(text: string, limit = MAX_FIELD_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/** Collapses a model-written label onto one trimmed line within `limit` characters. */
function oneLine(text: string, limit: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** Number of model calls mining `failures` failures takes. */
export function miningCalls(failures: number): number {
  return Math.ceil(failures / FAILURES_PER_CALL);
}

/**
 * The failure miner: Claude groups one capability's failures into a few
 * named failure modes. A goldfish: each call sees only a batch of clipped
 * failures, never the agent's instructions or earlier calls. Batches are
 * fixed by sorting the failures by id, so the same failures always make the
 * same requests. A mode is used only if it names at least one failure and
 * every id it cites is one of its batch's; any other is dropped and counted.
 * Modes of the same name from different batches are merged.
 */
export class FailureMiner {
  constructor(private readonly transport: StructuredTransport) {}

  async mine(failures: readonly FailureExample[]): Promise<MinedFailures> {
    const ordered = [...failures].sort((a, b) => a.id.localeCompare(b.id));
    const merged = new Map<string, FailureMode>();
    let rejected = 0;
    for (let start = 0; start < ordered.length; start += FAILURES_PER_CALL) {
      const batch = ordered.slice(start, start + FAILURES_PER_CALL);
      const known = new Set(batch.map((failure) => failure.id));
      const payload = JSON.stringify({
        failures: batch.map((failure) => ({
          id: failure.id,
          input: clipText(failure.input),
          output: clipText(failure.output),
          ...(failure.expected === null ? {} : { expected: clipText(failure.expected) }),
          whyItFailed: clipText(failure.reason),
        })),
      });
      const reply = await this.transport(INSTRUCTION, payload, MinedSchema);
      for (const mode of reply.modes) {
        const name = oneLine(mode.name, MAX_NAME_CHARS);
        const hypothesis = oneLine(mode.hypothesis, MAX_HYPOTHESIS_CHARS);
        const memberIds = [...new Set(mode.memberIds)];
        if (name === '' || hypothesis === '' || memberIds.length === 0 || memberIds.some((id) => !known.has(id))) {
          rejected += 1;
          continue;
        }
        const key = name.toLowerCase();
        const existing = merged.get(key);
        merged.set(key, existing
          ? { ...existing, memberIds: [...new Set([...existing.memberIds, ...memberIds])] }
          : { name, hypothesis, memberIds });
      }
    }
    const modes = [...merged.values()]
      .map((mode) => ({ ...mode, memberIds: [...mode.memberIds].sort() }))
      .sort((a, b) => b.memberIds.length - a.memberIds.length || a.name.localeCompare(b.name))
      .slice(0, MAX_FAILURE_MODES);
    return { modes, rejected };
  }
}
