/**
 * What a run answered, read from an execution's recorded `outputs`: the JSON map of each DAG
 * node's result (`{ "respond": { "output": "Paris", ... } }`) that a manifest run stores.
 */

import { z } from 'zod';

/** One node's answer in a run. */
export interface NodeOutput {
  readonly nodeId: string;
  readonly output: string;
}

const NodeResultsSchema = z.record(z.string(), z.object({ output: z.string() }));

/**
 * Each node's output text, in the order the run recorded them, or an empty list when the
 * outputs are not a node-result map (a run that failed before any node answered).
 */
export function nodeOutputs(outputs: string): NodeOutput[] {
  let raw: unknown;
  try {
    raw = JSON.parse(outputs) as unknown;
  } catch {
    return [];
  }
  const parsed = NodeResultsSchema.safeParse(raw);
  if (!parsed.success) return [];
  return Object.entries(parsed.data).map(([nodeId, result]) => ({ nodeId, output: result.output }));
}
