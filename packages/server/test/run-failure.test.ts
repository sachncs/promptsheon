import { describe, expect, it } from 'vitest';
import { describeRunFailure, withoutServerPaths } from '../src/application/run-failure.js';
import { CheckVerdictSchema } from '../src/application/steward-checkpoints.js';

describe('describeRunFailure', () => {
  it('says in one sentence which provider refused a step and why, and keeps the raw body, without server paths, as the detail', () => {
    const raw = 'node review-tagger failed: Anthropic responded 501: {"type":"error","error":{"type":"api_error","message":"no recorded Claude exchange (model claude-haiku-5-5) in /Users/someone/repo/frontend/tests/e2e/claude-cassettes; record it locally"}}';
    const failure = describeRunFailure(raw);
    expect(failure.summary).toBe('step review-tagger got no answer from the model, because Anthropic refused the request (HTTP 501)');
    expect(failure.detail).toContain('Anthropic responded 501: {"type":"error"');
    expect(failure.detail).toContain('in [server path]; record it locally');
    expect(failure.detail).not.toContain('/Users/');
  });

  it('words each kind of provider status for the person reading it', () => {
    const summary = (status: number) => describeRunFailure(`OpenAI responded ${status}: {"error":{}}`).summary;
    expect(summary(401)).toBe('the agent got no answer from the model, because OpenAI rejected the model credentials (HTTP 401); check the model provider settings');
    expect(summary(429)).toMatch(/OpenAI was rate limiting requests \(HTTP 429\); try again later$/);
    expect(summary(529)).toMatch(/OpenAI was overloaded \(HTTP 529\)/);
    expect(summary(500)).toMatch(/OpenAI had an internal error \(HTTP 500\)/);
    expect(summary(400)).toMatch(/OpenAI rejected the request \(HTTP 400\)$/);
    expect(describeRunFailure('node a failed: Anthropic request failed: ECONNREFUSED').summary).toBe('step a got no answer from the model, because Anthropic could not be reached');
  });

  it('keeps a failure of the platform\'s own as it is, with no detail when there is nothing more to say', () => {
    expect(describeRunFailure('run budget exceeded')).toEqual({ summary: 'run budget exceeded' });
    expect(describeRunFailure('paused: awaiting a grant')).toEqual({ summary: 'paused: awaiting a grant' });
    const long = `tool failed\n${'x'.repeat(10)}`;
    expect(describeRunFailure(long)).toEqual({ summary: 'tool failed', detail: long });
    expect(describeRunFailure('y'.repeat(300)).summary).toBe(`${'y'.repeat(200)}…`);
  });
});

describe('withoutServerPaths', () => {
  it('hides absolute file paths but leaves API routes and URLs alone', () => {
    expect(withoutServerPaths('read /var/lib/promptsheon/data.db failed')).toBe('read [server path] failed');
    expect(withoutServerPaths('open C:\\srv\\promptsheon\\data.db failed')).toBe('open [server path] failed');
    expect(withoutServerPaths('POST /v1/messages at https://api.example.com/a/b/c')).toBe('POST /v1/messages at https://api.example.com/a/b/c');
  });
});

describe('stored check verdicts', () => {
  it('reads a verdict saved before `checked` existed with the old "not verified" evidence as never checked', () => {
    const legacy = { id: 'c1', kind: 'criterion', statement: 's', met: false, evidence: 'not verified' };
    expect(CheckVerdictSchema.parse(legacy)).toEqual({ ...legacy, checked: false });
    const judged = { id: 'c1', kind: 'criterion', statement: 's', met: false, evidence: 'the reply has no tag' };
    expect(CheckVerdictSchema.parse(judged)).toEqual(judged);
    expect(CheckVerdictSchema.parse({ ...judged, checked: false })).toEqual({ ...judged, checked: false });
  });
});
