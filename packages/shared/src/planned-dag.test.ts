import { describe, expect, it } from 'vitest';
import { findGraphErrors } from './dag-graph.js';
import { PlannedDagSchema, type PlannedDag } from './planned-dag.js';

function node(id: string) {
  return { id, name: id, description: '', goal: `do ${id}`, suggestedPrompt: '' };
}

function plan(overrides: Partial<PlannedDag> = {}): PlannedDag {
  return {
    goal: 'ship it',
    acceptanceCriteria: ['works'],
    nodes: [node('a'), node('b')],
    edges: [{ from: 'a', to: 'b', mapping: {} }],
    syntheticCases: [],
    passThreshold: 0.7,
    ...overrides,
  };
}

describe('findGraphErrors', () => {
  it('accepts a valid DAG and an empty graph', () => {
    expect(findGraphErrors(['a', 'b', 'c'], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'c' }])).toEqual([]);
    expect(findGraphErrors([], [])).toEqual([]);
  });

  it('reports duplicates, self-loops, dangling edges and cycles', () => {
    expect(findGraphErrors(['a', 'a'], [])).toEqual(['duplicate node id: a']);
    expect(findGraphErrors(['a'], [{ from: 'a', to: 'a' }])).toContain('self-loop on node a');
    expect(findGraphErrors(['a'], [{ from: 'a', to: 'x' }])).toEqual(['edge a->x references missing target x']);
    expect(findGraphErrors(['a'], [{ from: 'x', to: 'a' }])).toEqual(['edge x->a references missing source x']);
    expect(findGraphErrors(['a', 'b', 'c'], [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }]))
      .toEqual(['cycle detected: a -> b -> c -> a']);
  });
});

describe('PlannedDagSchema', () => {
  it('accepts a well-formed plan and a degraded plan', () => {
    expect(PlannedDagSchema.safeParse(plan()).success).toBe(true);
    expect(PlannedDagSchema.safeParse(plan({ nodes: [node('root')], edges: [], degraded: true, degradedReason: 'model unusable' })).success).toBe(true);
  });

  it('rejects structural violations with the graph message', () => {
    const cases: Array<[Partial<PlannedDag>, string]> = [
      [{ nodes: [node('a'), node('a')], edges: [] }, 'duplicate node id: a'],
      [{ edges: [{ from: 'a', to: 'zzz', mapping: {} }] }, 'references missing target zzz'],
      [{ edges: [{ from: 'a', to: 'a', mapping: {} }] }, 'self-loop on node a'],
      [{ edges: [{ from: 'a', to: 'b', mapping: {} }, { from: 'b', to: 'a', mapping: {} }] }, 'cycle detected'],
    ];
    for (const [overrides, fragment] of cases) {
      const result = PlannedDagSchema.safeParse(plan(overrides));
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(fragment);
    }
  });

  it('rejects oversized plans', () => {
    const many = Array.from({ length: 8 }, (_, i) => node(`n${i}`));
    expect(PlannedDagSchema.safeParse(plan({ nodes: many, edges: [] })).success).toBe(false);
    const edges = Array.from({ length: 22 }, () => ({ from: 'a', to: 'b', mapping: {} }));
    expect(PlannedDagSchema.safeParse(plan({ edges })).success).toBe(false);
    const mapping = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v']));
    expect(PlannedDagSchema.safeParse(plan({ edges: [{ from: 'a', to: 'b', mapping }] })).success).toBe(false);
    expect(PlannedDagSchema.safeParse(plan({ syntheticCases: Array.from({ length: 11 }, () => ({ input: 1, expected: 2 })) })).success).toBe(false);
  });
});
