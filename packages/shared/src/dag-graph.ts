/** Minimal edge shape the graph checks need; richer edge types satisfy it structurally. */
export interface GraphEdge {
  from: string;
  to: string;
}

/**
 * Check the structure of a directed graph given its node ids and edges.
 *
 * Reports duplicate node ids, self-loops, edges that reference a missing
 * node, and cycles (with the offending path). An empty result means the
 * graph is a valid DAG. Pure and dependency-free so planners, executors and
 * the frontend can share one definition of "valid".
 */
export function findGraphErrors(nodeIds: readonly string[], edges: readonly GraphEdge[]): string[] {
  const errors: string[] = [];

  const ids = new Set<string>();
  for (const id of nodeIds) {
    if (ids.has(id)) errors.push(`duplicate node id: ${id}`);
    ids.add(id);
  }

  const adjacency = new Map<string, string[]>();
  for (const id of ids) adjacency.set(id, []);
  for (const edge of edges) {
    if (edge.from === edge.to) errors.push(`self-loop on node ${edge.from}`);
    const fromKnown = ids.has(edge.from);
    const toKnown = ids.has(edge.to);
    if (!fromKnown) errors.push(`edge ${edge.from}->${edge.to} references missing source ${edge.from}`);
    if (!toKnown) errors.push(`edge ${edge.from}->${edge.to} references missing target ${edge.to}`);
    if (fromKnown && toKnown) adjacency.get(edge.from)?.push(edge.to);
  }

  // White/gray/black DFS: meeting a gray node again closes a cycle.
  const color = new Map<string, 0 | 1 | 2>();
  const path: string[] = [];
  const visit = (node: string): void => {
    const state = color.get(node) ?? 0;
    if (state === 1) {
      errors.push(`cycle detected: ${[...path, node].join(' -> ')}`);
      return;
    }
    if (state === 2) return;
    color.set(node, 1);
    path.push(node);
    for (const next of adjacency.get(node) ?? []) visit(next);
    path.pop();
    color.set(node, 2);
  };
  for (const id of ids) visit(id);

  return errors;
}
