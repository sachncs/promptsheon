import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CedarAuthorizer } from './authorizer.js';
import { principalEntities, principalToUid, type Principal } from './principal.js';
import { CedarToolPolicy } from './tool-authorizer.js';
import type { ToolCallRequest } from '../application/execution-ports.js';

/**
 * The Cedar action entity UID. The authorizer matches the
 * `principal` against the policy's principal clauses; the action
 * and resource here are the test inputs.
 */
export type PolicyCase = RequestCase | ToolCallCase;

/** A request of a principal, as the route gates make. */
export interface RequestCase {
  name: string;
  principal: Principal;
  action: { type: string; id: string };
  resource: { type: string; id: string };
  context?: Record<string, unknown>;
  expected: 'allow' | 'deny';
}

/** A tool call an agent's run makes, decided by the same tool policy the executor uses. */
export interface ToolCallCase {
  name: string;
  toolCall: ToolCallRequest;
  expected: 'allow' | 'deny';
}

/** Outcome of running policy test cases: total, passing, failing and the mismatches. */
export interface PolicyEvalResult {
  totalCases: number;
  pass: number;
  fail: number;
  mismatches: Array<{ name: string; expected: 'allow' | 'deny'; actual: 'allow' | 'deny'; reasons: string[] }>;
}

/**
 * Load the regression cases. The file is intentionally
 * hand-authored so a Cedar policy change shows up as a
 * diff against the previous expectation matrix.
 */
export function loadPolicyCases(path: string): PolicyCase[] {
  const raw = readFileSync(path, 'utf-8');
  const parsed = JSON.parse(raw) as { cases: PolicyCase[] };
  if (!Array.isArray(parsed.cases)) {
    throw new Error(`policy cases file at ${path} is malformed: missing 'cases' array`);
  }
  return parsed.cases;
}

/**
 * Run every case against the loaded policy. Returns the pass/fail
 * summary; the caller (CLI) decides what to do with mismatches.
 *
 * The cases are an end-to-end test of the policy + schema + engine
 * pipeline.
 */
export async function evaluatePolicy(
  authorizer: CedarAuthorizer,
  cases: PolicyCase[],
): Promise<PolicyEvalResult> {
  let pass = 0;
  let fail = 0;
  const mismatches: PolicyEvalResult['mismatches'] = [];
  const tools = new CedarToolPolicy(authorizer);
  for (const c of cases) {
    const result = 'toolCall' in c
      ? { ...tools.decide(c.toolCall), reasons: [] }
      : authorizer.authorize({
        principal: principalToUid(c.principal),
        entities: principalEntities(c.principal),
        action: { __entity: { type: c.action.type, id: c.action.id } },
        resource: { __entity: { type: c.resource.type, id: c.resource.id } },
        context: c.context,
      });
    const actual = result.allow ? 'allow' : 'deny';
    if (actual === c.expected) {
      pass += 1;
    } else {
      fail += 1;
      mismatches.push({
        name: c.name,
        expected: c.expected,
        actual,
        reasons: result.reasons,
      });
    }
  }
  return { totalCases: cases.length, pass, fail, mismatches };
}

/**
 * CLI entry point: `pnpm policy:eval`. Reads the cases file,
 * runs the harness, and exits 1 on any mismatch so a Cedar
 * policy edit that breaks an existing rule fails CI immediately.
 */
export async function runPolicyEvalCli(
  policyPath: string,
  casesPath: string,
): Promise<number> {
  const authorizer = new CedarAuthorizer({ policyPath: resolve(policyPath) });
  authorizer.load();
  const cases = loadPolicyCases(resolve(casesPath));
  const result = await evaluatePolicy(authorizer, cases);
  console.log(
    `policy:eval ${result.pass}/${result.totalCases} passed (${result.fail} mismatch)`,
  );
  for (const m of result.mismatches) {
    console.log(
      `  ✗ ${m.name} expected=${m.expected} actual=${m.actual} reasons=${JSON.stringify(m.reasons)}`,
    );
  }
  return result.fail > 0 ? 1 : 0;
}