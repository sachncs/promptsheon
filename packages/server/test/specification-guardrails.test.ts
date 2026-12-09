import { describe, expect, it } from 'vitest';
import type { AgentSpecification } from '@promptsheon/shared';
import { guardrailPhases, unenforceableGuardrails } from '../src/application/specification-guardrails.js';

type Guardrail = AgentSpecification['guardrails'][number];
const guardrail = (overrides: Partial<Guardrail>): Guardrail => ({ id: 'g', kind: 'output', rule: 'rule', failureMode: 'block', config: {}, ...overrides });

describe('specification guardrails', () => {
  it('compiles checkable rules into the phases they apply to', () => {
    const { pre, post } = guardrailPhases([
      guardrail({ kind: 'input', config: { terms: ['secret'] } }),
      guardrail({ kind: 'output', config: { pattern: 'TICKET-\\d+' } }),
      guardrail({ kind: 'content', config: { allowedKeys: ['answer'] } }),
    ]);
    expect(pre.map((spec) => spec.type)).toEqual(['blocklist', 'schema']);
    expect(post.map((spec) => spec.type)).toEqual(['regex', 'schema']);
  });

  it.each(['block', 'warn', 'redact'] as const)('refuses a free-text %s rule instead of compiling one that fails every run', (failureMode) => {
    const rules = [guardrail({ failureMode, rule: 'Be polite' })];
    expect(() => guardrailPhases(rules)).toThrow('guardrail "Be polite" cannot be enforced: it has no machine-checkable config');
    expect(unenforceableGuardrails(rules)).toEqual([expect.objectContaining({ code: 'GUARDRAIL_UNENFORCEABLE', path: ['guardrails', '0'] })]);
  });

  it('refuses an explicit llm-judge type and an unsafe pattern', () => {
    expect(unenforceableGuardrails([
      guardrail({ config: { type: 'llm-judge' } }),
      guardrail({ config: { pattern: '(a+)+$' } }),
    ]).map((issue) => issue.path)).toEqual([['guardrails', '0'], ['guardrails', '1']]);
  });

  it('leaves tool rules to the tool authorizer', () => {
    const rules = [guardrail({ kind: 'tool', rule: 'Only allowed tools' })];
    expect(guardrailPhases(rules)).toEqual({ pre: [], post: [] });
    expect(unenforceableGuardrails(rules)).toEqual([]);
  });
});
