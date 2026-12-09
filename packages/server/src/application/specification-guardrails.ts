import { GuardrailSpecSchema, type AgentSpecification, type GuardrailSpec } from '@promptsheon/shared';

type SpecificationGuardrail = AgentSpecification['guardrails'][number];

const GUARDRAIL_TYPE_CONFIG_KEYS = [
  ['pattern', 'regex'],
  ['terms', 'blocklist'],
  ['allowedKeys', 'schema'],
] as const;

/** The outcome of compiling one specification guardrail for the executor. */
type CompiledGuardrail = { ok: true; spec: GuardrailSpec } | { ok: false; reason: string };

/**
 * Compiles a specification guardrail into an executable one: an explicit
 * `config.type` wins, otherwise the shape of its config decides. A rule with
 * nothing machine-checkable would need an LLM judge, which is not
 * implemented, so it is refused rather than compiled into a guardrail that
 * fails every run.
 */
function compileGuardrail(guardrail: SpecificationGuardrail): CompiledGuardrail {
  const declared = GuardrailSpecSchema.shape.type.safeParse(guardrail.config['type']);
  const type = declared.success ? declared.data : GUARDRAIL_TYPE_CONFIG_KEYS.find(([key]) => key in guardrail.config)?.[1];
  if (type === undefined || type === 'llm-judge') {
    return { ok: false, reason: 'it has no machine-checkable config (pattern, terms or allowedKeys), and free-text rules cannot be enforced' };
  }
  const parsed = GuardrailSpecSchema.safeParse({
    type,
    config: { rule: guardrail.rule, ...guardrail.config },
    enabled: true,
    onFailure: guardrail.failureMode,
  });
  if (!parsed.success) return { ok: false, reason: parsed.error.issues.map((issue) => issue.message).join('; ') };
  return { ok: true, spec: parsed.data };
}

/** `tool` rules are enforced by the tool authorizer (`permissions.allowedTools`), not compiled here. */
function isExecutorGuardrail(guardrail: SpecificationGuardrail): boolean {
  return guardrail.kind !== 'tool';
}

/** A specification guardrail the executor cannot enforce, as a validation issue. */
export interface GuardrailIssue {
  code: 'GUARDRAIL_UNENFORCEABLE';
  message: string;
  path: string[];
}

/** Lists every executor guardrail in a specification that cannot be enforced. */
export function unenforceableGuardrails(guardrails: readonly SpecificationGuardrail[]): GuardrailIssue[] {
  return guardrails.flatMap((guardrail, index) => {
    if (!isExecutorGuardrail(guardrail)) return [];
    const compiled = compileGuardrail(guardrail);
    return compiled.ok ? [] : [{
      code: 'GUARDRAIL_UNENFORCEABLE' as const,
      message: `guardrail "${guardrail.rule}" cannot be enforced: ${compiled.reason}`,
      path: ['guardrails', String(index)],
    }];
  });
}

/**
 * Splits specification guardrails into the executor's input and output
 * phases. `content` and `policy` rules apply to both. Throws when a
 * guardrail cannot be enforced, so a run never proceeds without it.
 */
export function guardrailPhases(guardrails: readonly SpecificationGuardrail[]): { pre: GuardrailSpec[]; post: GuardrailSpec[] } {
  const pre: GuardrailSpec[] = [];
  const post: GuardrailSpec[] = [];
  for (const guardrail of guardrails.filter(isExecutorGuardrail)) {
    const compiled = compileGuardrail(guardrail);
    if (!compiled.ok) throw new Error(`guardrail "${guardrail.rule}" cannot be enforced: ${compiled.reason}`);
    if (guardrail.kind === 'input' || guardrail.kind === 'content' || guardrail.kind === 'policy') pre.push(compiled.spec);
    if (guardrail.kind === 'output' || guardrail.kind === 'content' || guardrail.kind === 'policy') post.push(compiled.spec);
  }
  return { pre, post };
}
