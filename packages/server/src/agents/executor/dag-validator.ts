import { findGraphErrors, type Manifest } from '@promptsheon/shared';

/**
 * Every ordering constraint of a manifest as an edge: its data edges plus one
 * edge from each `dependsOn` entry to the node that declares it. A
 * `dependsOn` entry orders nodes without passing output.
 */
export function orderingEdges(manifest: Manifest): Array<{ from: string; to: string }> {
  return [
    ...manifest.edges.map((edge) => ({ from: edge.from, to: edge.to })),
    ...manifest.nodes.flatMap((node) => node.dependsOn.map((from) => ({ from, to: node.id }))),
  ];
}

/**
 * Validate the structural integrity of a Manifest DAG.
 * Returns a list of human-readable errors. Empty array means valid.
 *
 * Delegates to the shared graph checker so planner and executor agree on what
 * a valid graph is: unique node ids, no dangling edges or `dependsOn`
 * entries, no self-loops, no cycles. It also refuses node memory or state
 * the runtime does not provide, so a node that asks for it fails before it
 * runs instead of silently running stateless.
 */
export function validateDag(manifest: Manifest): { valid: boolean; errors: string[] } {
  const errors = findGraphErrors(manifest.nodes.map((node) => node.id), orderingEdges(manifest));
  if (manifest.memory.enabled && manifest.memory.type !== 'stateless') {
    errors.push(`memory type '${manifest.memory.type}' is not supported; use 'stateless'`);
  }
  for (const node of manifest.nodes) {
    if (node.state.enabled && node.state.type !== 'stateless') {
      errors.push(`node ${node.id}: state type '${node.state.type}' is not supported; use 'stateless'`);
    }
    if (node.manifest.memory.enabled && node.manifest.memory.type !== 'stateless') {
      errors.push(`node ${node.id}: memory type '${node.manifest.memory.type}' is not supported; use 'stateless'`);
    }
  }
  return { valid: errors.length === 0, errors };
}
