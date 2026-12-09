import { findGraphErrors, type Manifest } from '@promptsheon/shared';

/**
 * Validate the structural integrity of a Manifest DAG.
 * Returns a list of human-readable errors. Empty array means valid.
 *
 * Delegates to the shared graph checker so planner and executor agree on what
 * a valid graph is: unique node ids, no dangling edges, no self-loops, no cycles.
 */
export function validateDag(manifest: Manifest): { valid: boolean; errors: string[] } {
  const errors = findGraphErrors(manifest.nodes.map((node) => node.id), manifest.edges);
  return { valid: errors.length === 0, errors };
}
