import type { Manifest } from '@promptsheon/shared';

type DagNode = Manifest['nodes'][number];
type DagEdge = Manifest['edges'][number];

/** One named value delivered to a node from an upstream node. */
export interface UpstreamInput {
  /** Name the value is presented under in the downstream prompt. */
  name: string;
  /** Text handed to the downstream node. */
  text: string;
}

/** Raised when an edge mapping cannot be satisfied by the upstream output. */
export class EdgeMappingError extends Error {
  constructor(edge: Pick<DagEdge, 'from' | 'to'>, field: string) {
    super(`edge ${edge.from}->${edge.to} maps field '${field}' that the upstream output does not contain`);
    this.name = 'EdgeMappingError';
  }
}

/** Mapping value that selects the whole upstream output. */
export const WHOLE_OUTPUT_FIELD = '$';

/**
 * Resolves what one edge delivers to its target node.
 *
 * Contract: without a `mapping`, the whole upstream output is delivered under
 * the source node id. With a `mapping` of `{ inputName: field }`, each entry
 * delivers one value under `inputName`: `field` is a dot-separated path into
 * the upstream output parsed as JSON, or {@link WHOLE_OUTPUT_FIELD} for the
 * whole text. Non-string values are delivered as JSON. A path the upstream
 * output does not contain throws {@link EdgeMappingError}; a downstream node
 * must never run on silently missing data.
 */
export function resolveEdgeInputs(edge: DagEdge, upstreamOutput: string): UpstreamInput[] {
  const entries = Object.entries(edge.mapping);
  if (entries.length === 0) return [{ name: edge.from, text: upstreamOutput }];
  let parsed: unknown;
  let parsedOnce = false;
  return entries.map(([name, field]) => {
    if (field === WHOLE_OUTPUT_FIELD) return { name, text: upstreamOutput };
    if (!parsedOnce) {
      parsedOnce = true;
      try {
        parsed = JSON.parse(upstreamOutput);
      } catch {
        parsed = undefined;
      }
    }
    let value: unknown = parsed;
    for (const segment of field.split('.')) {
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) throw new EdgeMappingError(edge, field);
      value = (value as Record<string, unknown>)[segment];
    }
    return { name, text: typeof value === 'string' ? value : JSON.stringify(value) };
  });
}

/**
 * Builds the user message for one node: the user template filled with the
 * (possibly redacted) execution inputs and, when upstream nodes fed it, an
 * `# Upstream inputs` section with one `## name` block per delivered value,
 * in edge order. A Strands agent already carries the node's system prompt,
 * so it is sent only this.
 */
export function buildNodeUserMessage(node: DagNode, inputsJson: string, upstream: readonly UpstreamInput[]): string {
  const userTemplate = node.manifest.prompt.userTemplate || '{{input}}';
  const filled = userTemplate.replace(/\{\{input\}\}/g, () => inputsJson);
  const sections = [`# User input\n${filled}`];
  if (upstream.length > 0) {
    sections.push(`# Upstream inputs\n${upstream.map((entry) => `## ${entry.name}\n${entry.text}`).join('\n\n')}`);
  }
  return sections.join('\n\n');
}

/**
 * Builds the whole prompt for one node, for a model call that has no separate
 * system prompt: the node's system prompt, then its user message.
 */
export function buildNodePrompt(node: DagNode, inputsJson: string, upstream: readonly UpstreamInput[]): string {
  return `${node.manifest.prompt.systemPrompt}\n\n${buildNodeUserMessage(node, inputsJson, upstream)}`;
}
