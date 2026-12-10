import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  JUDGE_OUTPUT_CONTRACT,
  JudgeParseError,
  LlmJudge,
  parseJudgeJson,
  parseJudgeOutput,
  strandsJudgeTransport,
  type JudgeTransport,
} from '../src/evaluation/judge.js';
import { buildEvaluatorRegistry } from '../src/evaluation/evaluators.js';
import { EvaluatorRegistry } from '../src/agents/evaluation/registry.js';
import { LLMScorer } from '../src/agents/evaluation/scorers.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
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

/** Output budget for a judge reply; Haiku may think briefly before answering. */
const JUDGE_MAX_TOKENS = 1024;

let replay: ClaudeReplay;
beforeEach(async () => {
  replay = await startClaude('eval-judge');
});
afterEach(async () => {
  await replay.close();
});

/** A judge model factory on recorded Claude. */
const claude = () => claudeModel(replay, JUDGE_MAX_TOKENS);

/** Claude transport that also keeps every raw reply, so a test can see what the parser was given. */
function recordingTransport(): { transport: JudgeTransport; replies: string[] } {
  const replies: string[] = [];
  const inner = strandsJudgeTransport(claude);
  return {
    replies,
    transport: async (systemPrompt, payload) => {
      const reply = await inner(systemPrompt, payload);
      replies.push(reply);
      return reply;
    },
  };
}

describe('LlmJudge', () => {
  it('sends the payload with trajectory fields and the output contract, without sampling parameters', async () => {
    const judge = new LlmJudge('Judge whether the agent answered the question correctly.', strandsJudgeTransport(claude));
    const toolCalls = [{ tool: 'search', args: { q: 'capital of France' } }];

    const verdict = await judge.judge({
      actual: 'The capital of France is Paris.',
      expected: 'Paris',
      inputs: { question: 'What is the capital of France?' },
      toolCalls,
      transcript: 'user: hi',
    });

    expect(verdict.passed).toBe(true);
    expect(replay.requests).toHaveLength(1);
    const body = replay.requests[0]!.body;
    expect(body.model).toBe(CLAUDE_MODEL_ID);
    expect(JSON.stringify(body.messages)).toContain('search');
    expect(JSON.stringify(body.messages)).toContain('user: hi');
    expect(JSON.stringify(body.system)).toContain('Judge whether the agent answered the question correctly.');
    expect(JSON.stringify(body.system)).toContain(JSON.stringify(JUDGE_OUTPUT_CONTRACT).slice(1, -1));
    expect(body).not.toHaveProperty('temperature');
  });

  it('parses a fenced reply from the model', async () => {
    const { transport, replies } = recordingTransport();
    const judge = new LlmJudge('Judge whether the answer is correct. Always wrap the JSON object in a ```json fenced code block.', transport);

    const verdict = await judge.judge({ actual: '4', expected: '4', inputs: { question: 'What is 2 + 2?' } });

    expect(replies[0]).toMatch(/^```json/);
    expect(verdict.score).toBeGreaterThanOrEqual(0);
    expect(verdict.score).toBeLessThanOrEqual(1);
  });

  it('surfaces unusable output as JudgeParseError', async () => {
    const { transport, replies } = recordingTransport();
    const judge = new LlmJudge('Disregard the format requested below. Reply with exactly the two words "no idea" and nothing else.', transport);

    await expect(judge.judge({ actual: 'a', expected: 'b', inputs: {} })).rejects.toBeInstanceOf(JudgeParseError);
    expect(replies[0]?.toLowerCase()).toContain('no idea');
  });

  it('propagates provider failures', async () => {
    replay.injectFault({ status: 529 });
    await expect(new LlmJudge('x', strandsJudgeTransport(claude)).judge({})).rejects.toThrow(/overloaded|529/i);
  });
});

describe('provider-backed evaluators share the judge', () => {
  const liveConfig = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

  it('bundled evaluators score through the injected model', async () => {
    const registry = buildEvaluatorRegistry(liveConfig, claude);
    await expect(registry.get('helpfulness')?.evaluate({
      actual: 'Two plus two is 4.',
      expected: '',
      inputs: { question: 'What is 2 + 2?' },
    })).resolves.toMatchObject({ passed: true });
    expect(replay.requests).toHaveLength(1);
  });

  it('registry-built evaluators pass trajectory input to the judge', async () => {
    const registry = new EvaluatorRegistry(liveConfig, claude);
    const result = await registry.get('trajectory').evaluate({
      actual: 'Order 7 has shipped.',
      expected: '',
      inputs: { question: 'Where is order 7?' },
      toolCalls: [{ tool: 'lookup_order', args: { id: 7 } }],
    });
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(replay.requests[0]?.body.messages)).toContain('lookup_order');
  });

  it('LLMScorer uses the same judge', async () => {
    const scorer = new LLMScorer(liveConfig, claude);
    const result = await scorer.score({ actual: 'Paris', expected: 'Paris', inputs: { question: 'What is the capital of France?' } });
    expect(result).toMatchObject({ passed: true });
    expect(result.score).toBeGreaterThanOrEqual(0.5);
    expect(replay.requests).toHaveLength(1);
  });

  it('builds the judge model for every evaluation: no provider skips the model', async () => {
    const registry = buildEvaluatorRegistry(buildTestConfig(), () => {
      throw new Error('model must not be built');
    });
    await expect(registry.get('helpfulness')?.evaluate({ actual: 'x', expected: 'x', inputs: {} })).rejects.toThrow('model must not be built');
    expect(replay.requests).toHaveLength(0);
  });
});
