import { describe, it, expect } from 'vitest';
import { GraderRunner } from '../src/agents/evaluation/grader-runner.js';

describe('grader runner (deterministic graders)', () => {
  describe('regex_match', () => {
    it('passes when regex matches the configured field', async () => {
      const runner = new GraderRunner([
        { name: 'greet', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'hello', field: 'output' } },
      ]);
      const { results, passed, weightedScore } = await runner.run({ output: 'say hello to the world' });
      expect(results).toHaveLength(1);
      expect(results[0]?.passed).toBe(true);
      expect(results[0]?.score).toBe(1);
      expect(weightedScore).toBe(1);
      expect(passed).toBe(true);
    });

    it('fails when regex does not match', async () => {
      const runner = new GraderRunner([
        { name: 'greet', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'hello', field: 'output' } },
      ]);
      const { results, passed, weightedScore } = await runner.run({ output: 'goodbye' });
      expect(results[0]?.passed).toBe(false);
      expect(results[0]?.score).toBe(0);
      expect(weightedScore).toBe(0);
      expect(passed).toBe(false);
    });

    it('reports 0 score on invalid regex without crashing', async () => {
      const runner = new GraderRunner([
        { name: 'bad', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '[unclosed', field: 'output' } },
      ]);
      const { results } = await runner.run({ output: 'anything' });
      expect(results[0]?.passed).toBe(false);
      expect(results[0]?.reason).toContain('invalid regex');
    });

    it('refuses a catastrophically backtracking pattern instead of running it', async () => {
      const runner = new GraderRunner([
        { name: 'redos', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: '(a+)+$', field: 'output' } },
      ]);
      const started = performance.now();
      const { results, passed } = await runner.run({ output: `${'a'.repeat(40)}!` });
      expect(performance.now() - started).toBeLessThan(100);
      expect(passed).toBe(false);
      expect(results[0]?.reason).toContain('unsafe regex');
    });

    it('weights multiple graders into a single score', async () => {
      const runner = new GraderRunner([
        { name: 'has_hello', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'hello', field: 'output' } },
        { name: 'has_world', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'world', field: 'output' } },
        { name: 'has_goodbye', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'goodbye', field: 'output' } },
      ]);
      const { weightedScore } = await runner.run({ output: 'hello world' });
      // Two pass, one fail: 2/3
      expect(weightedScore).toBeCloseTo(2 / 3, 4);
    });
  });

  describe('schema_state_check', () => {
    it('passes when finalState matches required keys + types', async () => {
      const runner = new GraderRunner([
        {
          name: 'shape',
          kind: 'schema_state_check',
          weight: 1,
          config: {
            kind: 'schema_state_check',
            schema: {
              required: ['id', 'ok'],
              properties: { id: 'string', ok: 'boolean', count: 'number' },
            },
            field: 'finalState',
          },
        },
      ]);
      const { results } = await runner.run({
        output: '',
        finalState: { id: 'x', ok: true, count: 2 },
      });
      expect(results[0]?.passed).toBe(true);
    });

    it('fails when a required key is missing', async () => {
      const runner = new GraderRunner([
        {
          name: 'shape',
          kind: 'schema_state_check',
          weight: 1,
          config: {
            kind: 'schema_state_check',
            schema: { required: ['id', 'ok'] },
            field: 'finalState',
          },
        },
      ]);
      const { results } = await runner.run({ output: '', finalState: { id: 'x' } });
      expect(results[0]?.passed).toBe(false);
      expect(results[0]?.reason).toContain('missing');
    });

    it('fails and vetoes the trial on a type mismatch', async () => {
      const runner = new GraderRunner([
        {
          name: 'shape',
          kind: 'schema_state_check',
          weight: 1,
          config: {
            kind: 'schema_state_check',
            schema: { properties: { id: 'string' } },
            field: 'finalState',
          },
        },
      ]);
      const { results, weightedScore } = await runner.run({
        output: '',
        finalState: { id: 42 },
      });
      expect(results[0]?.passed).toBe(false);
      expect(results[0]?.score).toBe(0);
      expect(weightedScore).toBe(0);
    });
  });

  describe('tool_call_assertion', () => {
    it('passes when all expected calls are present and arg-shaped', async () => {
      const runner = new GraderRunner([
        {
          name: 'calls',
          kind: 'tool_call_assertion',
          weight: 1,
          config: {
            kind: 'tool_call_assertion',
            calls: [
              { tool: 'orders', argsMatcher: { id: 'o-1' } },
              { tool: 'shipments', argsMatcher: { trackingId: 't-1' } },
            ],
          },
        },
      ]);
      const { results } = await runner.run({
        output: '',
        toolCalls: [
          { tool: 'orders', args: { id: 'o-1' }, result: null },
          { tool: 'shipments', args: { trackingId: 't-1' }, result: null },
        ],
      });
      expect(results[0]?.passed).toBe(true);
      expect(results[0]?.score).toBe(1);
    });

    it('partially scores when only some expected calls appear', async () => {
      const runner = new GraderRunner([
        {
          name: 'calls',
          kind: 'tool_call_assertion',
          weight: 1,
          config: {
            kind: 'tool_call_assertion',
            calls: [
              { tool: 'orders', argsMatcher: { id: 'o-1' } },
              { tool: 'shipments', argsMatcher: { trackingId: 't-1' } },
            ],
          },
        },
      ]);
      const { results } = await runner.run({
        output: '',
        toolCalls: [{ tool: 'orders', args: { id: 'o-1' }, result: null }],
      });
      expect(results[0]?.passed).toBe(false);
      expect(results[0]?.score).toBe(0.5);
    });
  });

  describe('transcript_diff', () => {
    it('passes when transcript and reference overlap', async () => {
      const runner = new GraderRunner([
        {
          name: 'trans',
          kind: 'transcript_diff',
          weight: 1,
          config: { kind: 'transcript_diff', referenceTranscript: 'a\nb\nc' },
        },
      ]);
      const { results } = await runner.run({
        output: '',
        transcript: 'a\nb\nc',
      });
      expect(results[0]?.score).toBe(1);
      expect(results[0]?.passed).toBe(true);
    });
  });

  describe('weighted aggregation', () => {
    it('defaults to pass when weightedScore >= 0.5', async () => {
      const runner = new GraderRunner([
        { name: 'a', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'X', field: 'output' } },
      ]);
      const { weightedScore, passed } = await runner.run({ output: 'X' });
      expect(weightedScore).toBe(1);
      expect(passed).toBe(true);
    });

    it('returns zero weightedScore when no specs match', async () => {
      const runner = new GraderRunner([]);
      const { results, weightedScore } = await runner.run({ output: '' });
      expect(results).toEqual([]);
      expect(weightedScore).toBe(0);
    });
  });

  describe('schema_state_check types', () => {
    const schemaRunner = (properties: Record<string, string>) =>
      new GraderRunner([
        { name: 'shape', kind: 'schema_state_check', weight: 1, config: { kind: 'schema_state_check', schema: { properties }, field: 'finalState' } },
      ]);

    it.each([
      ['array', [1], true],
      ['array', { a: 1 }, false],
      ['object', [1], false],
      ['object', null, false],
      ['object', { a: 1 }, true],
      ['null', null, true],
      ['integer', 2, true],
      ['integer', 2.5, false],
      ['number', 2.5, true],
    ])('declared %s with value %j -> %s', async (declared, value, expected) => {
      expect((await schemaRunner({ v: declared }).run({ output: '', finalState: { v: value } })).results[0]?.passed).toBe(expected);
    });

    it('reports an unsupported schema instead of throwing', async () => {
      const runner = new GraderRunner([
        { name: 'shape', kind: 'schema_state_check', weight: 1, config: { kind: 'schema_state_check', schema: { required: 'id' }, field: 'finalState' } },
      ]);
      expect((await runner.run({ output: '', finalState: {} })).results[0]).toMatchObject({ passed: false });
    });
  });

  describe('llm_rubric', () => {
    const rubric = { name: 'rubric', kind: 'llm_rubric' as const, weight: 1, config: { kind: 'llm_rubric' as const, rubric: 'Is it polite?', model: 'm', anchors: [] } };

    it('is reported as not evaluated and never passes on its own', async () => {
      const result = await new GraderRunner([rubric]).run({ output: 'anything' });
      expect(result.results[0]).toMatchObject({ passed: false, score: 0, evaluated: false });
      expect(result.passed).toBe(false);
    });

    it('cannot lift a trial to pass even when every other grader passes', async () => {
      const result = await new GraderRunner([
        { name: 'has_ok', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'ok', field: 'output' } },
        { ...rubric, weight: 0.1 },
      ]).run({ output: 'ok' });
      expect(result.passed).toBe(false);
    });
  });

  describe('graders that check nothing', () => {
    it('does not count a tool-call assertion naming no calls as evaluated', async () => {
      const result = await new GraderRunner([
        { name: 'calls', kind: 'tool_call_assertion', weight: 1, config: { kind: 'tool_call_assertion', calls: [] } },
      ]).run({ output: 'ok', toolCalls: [] });
      expect(result.results[0]).toMatchObject({ passed: false, evaluated: false });
      expect(result.passed).toBe(false);
    });

    it('fails a transcript with no content instead of calling it reference-aligned', async () => {
      const result = await new GraderRunner([
        { name: 'diff', kind: 'transcript_diff', weight: 1, config: { kind: 'transcript_diff', referenceTranscript: 'hello\nworld' } },
      ]).run({ output: '', transcript: '  \n\n   ' });
      expect(result.results[0]).toMatchObject({ passed: false, score: 0 });
    });
  });

  describe('hard grader veto', () => {
    it('fails the trial when a required tool call is missing despite a high weighted score', async () => {
      const result = await new GraderRunner([
        { name: 'polite', kind: 'regex_match', weight: 9, config: { kind: 'regex_match', pattern: 'thanks', field: 'output' } },
        { name: 'calls', kind: 'tool_call_assertion', weight: 1, config: { kind: 'tool_call_assertion', calls: [{ tool: 'refund', argsMatcher: {} }] } },
      ]).run({ output: 'thanks', toolCalls: [] });
      expect(result.passed).toBe(false);
      expect(result.weightedScore).toBe(0);
      expect(result.vetoedBy).toEqual(['calls']);
    });

    it('does not veto on a failing soft grader', async () => {
      const result = await new GraderRunner([
        { name: 'a', kind: 'regex_match', weight: 3, config: { kind: 'regex_match', pattern: 'a', field: 'output' } },
        { name: 'b', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'zzz', field: 'output' } },
      ]).run({ output: 'a' });
      expect(result.vetoedBy).toEqual([]);
      expect(result.passed).toBe(true);
    });
  });

  describe('regex_match fields', () => {
    it('matches against the transcript and treats metadata as empty', async () => {
      const regex = (field: 'transcript' | 'metadata') =>
        new GraderRunner([{ name: 'r', kind: 'regex_match', weight: 1, config: { kind: 'regex_match', pattern: 'hi', field } }]);
      expect((await regex('transcript').run({ output: '', transcript: 'hi there' })).passed).toBe(true);
      expect((await regex('metadata').run({ output: 'hi' })).passed).toBe(false);
    });
  });

  describe('trajectory_match', () => {
    const trajectory = (config: { order: 'exact' | 'in_order' | 'any_order'; forbidden?: string[]; maxSteps?: number }) =>
      new GraderRunner([{ name: 'path', kind: 'trajectory_match', weight: 1, config: { kind: 'trajectory_match', expected: ['search', 'reply'], ...config } }]);
    const calls = (...tools: string[]) => tools.map((tool) => ({ tool, args: {} }));

    it('passes the expected path and scores extra calls down through precision', async () => {
      expect(await trajectory({ order: 'exact' }).run({ output: '', toolCalls: calls('search', 'reply') })).toMatchObject({ passed: true, weightedScore: 1 });
      const extra = await trajectory({ order: 'in_order' }).run({ output: '', toolCalls: calls('search', 'log', 'reply') });
      expect(extra.passed).toBe(true);
      expect(extra.weightedScore).toBeCloseTo(0.8, 12);
      expect(extra.results[0]?.reason).toBe('path: precision 0.67, recall 1.00');
    });

    it('fails a reordered path, a forbidden call, an overrun budget and a run with no calls', async () => {
      const reordered = await trajectory({ order: 'in_order' }).run({ output: '', toolCalls: calls('reply', 'search') });
      expect(reordered).toMatchObject({ passed: false, weightedScore: 0, vetoedBy: ['path'] });
      expect(reordered.results[0]?.reason).toContain('expected calls out of order');
      const forbidden = await trajectory({ order: 'in_order', forbidden: ['refund'] }).run({ output: '', toolCalls: calls('search', 'refund', 'reply') });
      expect(forbidden).toMatchObject({ passed: false, weightedScore: 0 });
      expect(forbidden.results[0]?.reason).toContain('forbidden: refund');
      expect((await trajectory({ order: 'in_order', maxSteps: 2 }).run({ output: '', toolCalls: calls('search', 'search', 'reply') })).passed).toBe(false);
      expect(await trajectory({ order: 'any_order' }).run({ output: '' })).toMatchObject({ passed: false, weightedScore: 0 });
    });
  });
});
