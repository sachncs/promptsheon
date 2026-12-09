import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  JUDGE_OUTPUT_CONTRACT,
  JudgeParseError,
  LlmJudge,
  parseJudgeJson,
  parseJudgeOutput,
  strandsJudgeTransport,
} from '../src/evaluation/judge.js';
import { buildEvaluatorRegistry } from '../src/evaluation/evaluators.js';
import { EvaluatorRegistry } from '../src/agents/evaluation/registry.js';
import { LLMScorer } from '../src/agents/evaluation/scorers.js';
import { ScriptedModel, errorTurn, textTurn } from './helpers/scripted-model.js';
import { buildTestConfig } from './helpers/config.js';

const GOOD = '{"score": 0.8, "passed": true, "reasoning": "close enough"}';

describe('parseJudgeJson with unbalanced prose braces', () => {
  it('finds the object after a stray opening brace in prose', () => {
    const text = `Note: the { bracket was never closed. ${GOOD}`;
    expect(parseJudgeOutput(text).score).toBe(0.8);
  });
});

describe('parseJudgeOutput', () => {
  it('parses bare JSON', () => {
    expect(parseJudgeOutput(GOOD)).toEqual({ score: 0.8, passed: true, reasoning: 'close enough' });
  });

  it('parses fenced JSON', () => {
    expect(parseJudgeOutput('```json\n' + GOOD + '\n```').score).toBe(0.8);
  });

  it('parses JSON after leading prose containing stray braces', () => {
    const text = `Here is my {considered} verdict:\n${GOOD}\nHope that helps.`;
    expect(parseJudgeOutput(text).passed).toBe(true);
  });

  it('handles braces inside string values', () => {
    const text = '{"score": 0.2, "passed": false, "reasoning": "missing } and { in output"}';
    expect(parseJudgeOutput(text).reasoning).toContain('missing }');
  });

  it.each([
    ['empty reply', ''],
    ['refusal prose', 'I cannot help with that.'],
    ['truncated JSON', '{"score": 0.8, "passed": tr'],
    ['score above 1', '{"score": 1.5, "passed": true, "reasoning": "x"}'],
    ['negative score', '{"score": -0.1, "passed": false, "reasoning": "x"}'],
    ['non-numeric score', '{"score": "high", "passed": true, "reasoning": "x"}'],
    ['missing passed', '{"score": 0.9, "reasoning": "x"}'],
  ])('rejects %s with a typed error', (_label, text) => {
    expect(() => parseJudgeOutput(text)).toThrow(JudgeParseError);
  });

  it('rejects a high score reported as failed and a low score reported as passed', () => {
    expect(() => parseJudgeOutput('{"score": 0.9, "passed": false, "reasoning": "x"}')).toThrow(/inconsistent/);
    expect(() => parseJudgeOutput('{"score": 0.1, "passed": true, "reasoning": "x"}')).toThrow(/inconsistent/);
  });

  it('keeps a bounded excerpt of the raw output on the error', () => {
    try {
      parseJudgeOutput('x'.repeat(5_000));
      expect.unreachable();
    } catch (error) {
      expect((error as JudgeParseError).rawOutput.length).toBeLessThanOrEqual(500);
    }
  });
});

describe('parseJudgeJson', () => {
  it('returns the first object matching the supplied schema', () => {
    const schema = z.object({ score: z.number().min(0).max(1), rationale: z.string() });
    const text = '{"other": 1} then {"score": 0.4, "rationale": "ok"}';
    expect(parseJudgeJson(text, schema)).toEqual({ score: 0.4, rationale: 'ok' });
  });
});

describe('LlmJudge', () => {
  it('sends the payload with trajectory fields and the output contract, without sampling parameters', async () => {
    const model = new ScriptedModel([textTurn(GOOD)]);
    const judge = new LlmJudge('Judge the trajectory.', strandsJudgeTransport(() => model));
    const toolCalls = [{ tool: 'search', args: { q: 'cats' } }];

    const verdict = await judge.judge({ actual: 'a', expected: 'b', inputs: {}, toolCalls, transcript: 'user: hi' });

    expect(verdict.passed).toBe(true);
    const call = model.calls[0];
    expect(JSON.stringify(call?.messages)).toContain('search');
    expect(JSON.stringify(call?.messages)).toContain('user: hi');
    expect(call?.systemPrompt).toContain('Judge the trajectory.');
    expect(call?.systemPrompt).toContain(JUDGE_OUTPUT_CONTRACT);
    expect(model.getConfig()).not.toHaveProperty('temperature');
  });

  it('parses a fenced reply from the model', async () => {
    const model = new ScriptedModel([textTurn('```json\n' + GOOD + '\n```')]);
    await expect(new LlmJudge('x', strandsJudgeTransport(() => model)).judge({})).resolves.toMatchObject({ score: 0.8 });
  });

  it('surfaces unusable output as JudgeParseError', async () => {
    const model = new ScriptedModel([textTurn('no idea')]);
    await expect(new LlmJudge('x', strandsJudgeTransport(() => model)).judge({})).rejects.toBeInstanceOf(JudgeParseError);
  });

  it('propagates provider failures', async () => {
    const model = new ScriptedModel([errorTurn(new Error('overloaded'))]);
    await expect(new LlmJudge('x', strandsJudgeTransport(() => model)).judge({})).rejects.toThrow('overloaded');
  });
});

describe('provider-backed evaluators share the judge', () => {
  const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5' });

  it('bundled evaluators score through the injected model', async () => {
    const model = new ScriptedModel([textTurn(GOOD)]);
    const registry = buildEvaluatorRegistry(liveConfig, () => model);
    await expect(registry.get('helpfulness')?.evaluate({ actual: 'a', expected: '', inputs: {} })).resolves.toMatchObject({ passed: true });
  });

  it('registry-built evaluators pass trajectory input to the judge', async () => {
    const model = new ScriptedModel([textTurn(GOOD)]);
    const registry = new EvaluatorRegistry(liveConfig, () => model);
    await registry.get('trajectory').evaluate({
      actual: 'done',
      expected: '',
      inputs: {},
      toolCalls: [{ tool: 'lookup_order', args: { id: 7 } }],
    });
    expect(JSON.stringify(model.calls[0]?.messages)).toContain('lookup_order');
  });

  it('LLMScorer uses the same judge', async () => {
    const model = new ScriptedModel([textTurn(GOOD)]);
    const scorer = new LLMScorer(liveConfig, () => model);
    await expect(scorer.score({ actual: 'a', expected: 'a', inputs: {} })).resolves.toMatchObject({ score: 0.8 });
  });

  it('simulated provider never builds a model', async () => {
    const registry = buildEvaluatorRegistry(buildTestConfig(), () => {
      throw new Error('model must not be built');
    });
    await expect(registry.get('helpfulness')?.evaluate({ actual: 'x', expected: 'x', inputs: {} })).resolves.toMatchObject({ passed: true });
  });
});
