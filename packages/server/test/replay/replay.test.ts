/**
 * Offline replay of recorded live runs. Each fixture is the model-level
 * traffic of one passing trial; replaying it through the real executor,
 * planner or compiler re-checks the full trajectory (tools called, arguments,
 * data flow, cost) without network access, so a regression in the product
 * code around the model fails here even though the model is not consulted.
 *
 * Re-record with `pnpm eval:record` when agent behaviour changes on purpose.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Fixture } from '../../evals/models.js';
import { replayModels } from '../../evals/models.js';
import { buildEvalConfig, runCase } from '../../evals/run-case.js';
import { loadCases } from '../../evals/schema.js';

const FIXTURES = new URL('./fixtures/', import.meta.url).pathname;

export function loadFixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as Fixture;
}

const cases = new Map(loadCases().map((evalCase) => [evalCase.id, evalCase]));
const passing = readdirSync(FIXTURES).filter((name) => name.endsWith('.json') && !name.endsWith('.failing.json')).sort();

describe('recorded live runs replay offline', () => {
  it('has a fixture for the tool loop, multi-node, truncation and injection scenarios', () => {
    const recorded = new Set(passing.map((name) => name.replace('.json', '')));
    for (const required of ['tool-04', 'multi-02', 'tool-09', 'tool-10', 'injection-01', 'injection-06']) expect(recorded, required).toContain(required);
  });

  it.each(passing)('%s still passes every trajectory check', async (name) => {
    const fixture = loadFixture(name);
    const evalCase = cases.get(fixture.caseId);
    expect(evalCase, `fixture ${name} names an unknown case`).toBeDefined();
    if (!evalCase) return;

    const outcome = await runCase(evalCase, buildEvalConfig('replay-unused'), replayModels(fixture));

    const failed = outcome.checks.filter((check) => !check.passed).map((check) => `${check.name}: ${check.detail}`);
    expect(failed).toEqual([]);
    expect(outcome.passed).toBe(true);
    const recordedCalls = Object.values(fixture.streams).reduce((sum, turns) => sum + turns.length, 0);
    expect(outcome.modelCalls).toBe(recordedCalls);
  });
});
