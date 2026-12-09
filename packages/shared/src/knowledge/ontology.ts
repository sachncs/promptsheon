import { ACYCLIC_RELATIONS, type KnowledgeConcept, type OkfIssue, type RelationType } from './okf.js';

/**
 * Integrity rules for the typed-relation ontology layered on OKF.
 *
 * OKF links are untyped and a consumer must tolerate broken ones, so these
 * checks are what make the relations usable for reasoning: hierarchies are
 * acyclic, a term resolves to exactly one concept, and every relation points
 * at a concept that exists.
 */

/** Canonical form of a term for alias and title matching. */
export function normaliseTerm(term: string): string {
  return term.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, ' ').trim();
}

/**
 * Check the ontology formed by `concepts`. Errors make it unusable for
 * reasoning (cycles, ambiguous terms); warnings are tolerated gaps.
 */
export function checkOntology(concepts: readonly KnowledgeConcept[]): OkfIssue[] {
  const issues: OkfIssue[] = [];
  const byId = new Map(concepts.map((concept) => [concept.id, concept]));
  const terms = new Map<string, string>();

  for (const concept of concepts) {
    const path = `${concept.id}.md`;
    for (const term of new Set([concept.title, ...concept.aliases].map(normaliseTerm).filter(Boolean))) {
      const owner = terms.get(term);
      if (owner && owner !== concept.id) {
        issues.push({ severity: 'error', path, message: `term "${term}" also names ${owner}; a term must resolve to one concept` });
      } else {
        terms.set(term, concept.id);
      }
    }
    for (const relation of concept.relations) {
      if (relation.target === concept.id) {
        issues.push({ severity: 'error', path, message: `${relation.type} relation points at the concept itself` });
        continue;
      }
      const target = byId.get(relation.target);
      if (!target) {
        issues.push({ severity: 'warning', path, message: `${relation.type} target ${relation.target} does not exist` });
      } else if (relation.type === 'supersedes' && target.status !== 'deprecated') {
        issues.push({ severity: 'warning', path, message: `supersedes ${relation.target}, which is not deprecated` });
      }
    }
  }

  for (const type of ACYCLIC_RELATIONS) {
    const cycle = findCycle(concepts, type);
    if (cycle) issues.push({ severity: 'error', path: `${cycle[0]}.md`, message: `${type} cycle: ${cycle.join(' -> ')}` });
  }
  return issues;
}

/** The first cycle in the `type` relation graph, as a closed path of concept IDs, or null. */
function findCycle(concepts: readonly KnowledgeConcept[], type: RelationType): string[] | null {
  const edges = new Map<string, string[]>();
  for (const concept of concepts) {
    edges.set(concept.id, concept.relations.filter((relation) => relation.type === type).map((relation) => relation.target));
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 'visiting');
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      if (state.get(next) === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (!state.has(next)) {
        const cycle = visit(next);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  };
  for (const concept of concepts) {
    if (state.has(concept.id)) continue;
    const cycle = visit(concept.id);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Concept IDs reachable from `startId` over `type` relations, nearest first,
 * excluding the start. Safe on cyclic data: each concept is visited once.
 */
export function relationClosure(concepts: readonly KnowledgeConcept[], startId: string, type: RelationType, maxDepth = 8): string[] {
  const byId = new Map(concepts.map((concept) => [concept.id, concept]));
  const seen = new Set([startId]);
  const order: string[] = [];
  let frontier = [startId];
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const relation of byId.get(id)?.relations ?? []) {
        if (relation.type !== type || seen.has(relation.target)) continue;
        seen.add(relation.target);
        order.push(relation.target);
        next.push(relation.target);
      }
    }
    frontier = next;
  }
  return order;
}
