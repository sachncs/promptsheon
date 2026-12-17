import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditChain } from '../../src/audit/chain.js';
import { PreconditionFailedError, PreconditionGate } from '../../src/application/precondition-gate.js';
import type { CommandResult, CommandRunner } from '../../src/preconditions/command-runner.js';
import { ExecutableAllowList } from '../../src/preconditions/executables.js';
import { PreconditionRepo } from '../../src/repos/precondition.js';
import { buildEnforcedTestDb, seedOrg, type SeededOrg } from '../helpers/member-app.js';

const TRUE = '/usr/bin/true';
const FALSE = '/usr/bin/false';
const VERSION_ID = 'version-1';

const passed: CommandResult = { outcome: 'passed', exitCode: 0, durationMs: 3, detail: '', outputExcerpt: 'ok' };
const failed: CommandResult = { outcome: 'failed', exitCode: 2, durationMs: 4, detail: 'exited with code 2', outputExcerpt: 'db down' };

/**
 * The gate an invocation passes before it runs: every enabled precondition of
 * the capability, in order, stopping at the first that does not pass; refused
 * programs never start; each check that runs is stored and audited once, and
 * reused for a short while.
 */
describe('PreconditionGate', () => {
  let db: Database.Database;
  let org: SeededOrg;
  let repo: PreconditionRepo;
  let clock: number;

  const runnerOf = (results: Record<string, CommandResult>) =>
    vi.fn<CommandRunner>(async (argv) => results[argv[0]!] ?? passed);
  const gateOf = (run: CommandRunner, executables = [TRUE, FALSE]) =>
    new PreconditionGate({ store: repo, audit: new AuditChain(db), run, executables: ExecutableAllowList.of(executables), resultTtlMs: 1_000, now: () => clock });
  const add = (name: string, argv: string[], enabled = true) =>
    repo.createInOrg({ capabilityId: org.capabilityId, name, argv, enabled, timeoutSec: 7 }, org.orgId)!;
  const check = (gate: PreconditionGate) => gate.assertSatisfied({ organizationId: org.orgId, capabilityVersionId: VERSION_ID, actorId: 'u-1' });
  const audited = () => db.prepare(`SELECT details, organization_id FROM audit_entries WHERE action = 'precondition.check' ORDER BY rowid`).all() as Array<{ details: string; organization_id: string }>;

  beforeEach(() => {
    db = buildEnforcedTestDb();
    org = seedOrg(db, 1);
    db.prepare(`INSERT INTO capability_versions (id, capability_id, version, created_at) VALUES (?, ?, 1, '2026-01-01T00:00:00.000Z')`).run(VERSION_ID, org.capabilityId);
    repo = new PreconditionRepo(db);
    clock = Date.parse('2026-12-01T00:00:00.000Z');
  });

  afterEach(() => db.close());

  it('lets an invocation through when every enabled precondition passes, ignoring disabled ones', async () => {
    add('first', [TRUE, 'a']);
    add('off', [FALSE], false);
    const run = runnerOf({});

    await expect(check(gateOf(run))).resolves.toBeUndefined();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([TRUE, 'a'], { timeoutMs: 7_000 });
  });

  it('checks the capability\'s preconditions for work that names the capability rather than a version, auditing no version', async () => {
    const broken = add('db reachable', [FALSE]);
    add('off', [TRUE], false);
    const other = seedOrg(db, 2);
    const run = runnerOf({ [FALSE]: failed });
    const gate = gateOf(run);

    const refusal = await gate.assertSatisfied({ organizationId: org.orgId, capabilityId: org.capabilityId, actorId: null }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(PreconditionFailedError);
    expect((refusal as PreconditionFailedError).refusal()).toEqual({
      code: 'PRECONDITION_FAILED',
      message: 'precondition "db reachable" did not pass: exited with code 2; output ends: db down',
      precondition: { id: broken.id, name: 'db reachable', outcome: 'failed', checkedAt: '2026-12-01T00:00:00.000Z' },
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(audited()[0]!.details)).toMatchObject({ id: broken.id, capabilityVersionId: null });
    // Another organization naming the capability finds none of its preconditions.
    await expect(gate.assertSatisfied({ organizationId: other.orgId, capabilityId: org.capabilityId, actorId: null })).resolves.toBeUndefined();
  });

  it('runs them in the order they were added and stops at the first that fails, naming it', async () => {
    add('ok', [TRUE]);
    const broken = add('db reachable', [FALSE]);
    add('never reached', [TRUE, 'later']);
    const run = runnerOf({ [FALSE]: failed });

    const refusal = await check(gateOf(run)).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(PreconditionFailedError);
    expect(refusal).toMatchObject({ precondition: { id: broken.id, name: 'db reachable' }, check: { outcome: 'failed', exitCode: 2 } });
    expect((refusal as Error).message).toBe('precondition "db reachable" did not pass: exited with code 2; output ends: db down');
    expect(run.mock.calls.map(([argv]) => argv)).toEqual([[TRUE], [FALSE]]);
  });

  it('stores each check as the precondition\'s last check and audits it in the organization', async () => {
    const broken = add('db reachable', [FALSE, '-h', 'db']);

    await expect(check(gateOf(runnerOf({ [FALSE]: failed })))).rejects.toBeInstanceOf(PreconditionFailedError);

    expect(repo.findByIdInOrg(broken.id, org.orgId)?.lastCheck).toEqual({
      outcome: 'failed', checkedAt: '2026-12-01T00:00:00.000Z', detail: 'exited with code 2; output ends: db down', exitCode: 2, durationMs: 4,
    });
    const [entry, ...rest] = audited();
    expect(rest).toEqual([]);
    expect(entry?.organization_id).toBe(org.orgId);
    expect(JSON.parse(entry!.details)).toMatchObject({ id: broken.id, capabilityVersionId: VERSION_ID, argv: [FALSE, '-h', 'db'], outcome: 'failed', exitCode: 2 });
  });

  it('refuses a program the operator did not allow without starting it, and records why', async () => {
    const curl = add('curl', ['/usr/bin/curl', 'https://example.com']);
    const run = runnerOf({});

    const refusal = await check(gateOf(run)).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ check: { outcome: 'refused', detail: expect.stringContaining('PROMPTSHEON_PRECONDITION_EXECUTABLES') } });
    expect(run).not.toHaveBeenCalled();
    expect(repo.findByIdInOrg(curl.id, org.orgId)?.lastCheck?.outcome).toBe('refused');
    expect(audited()).toHaveLength(1);
  });

  it('refuses every enabled precondition while the operator allows no program, but lets a capability without one through', async () => {
    const run = runnerOf({});
    await expect(check(gateOf(run, []))).resolves.toBeUndefined();

    add('ready', [TRUE]);
    await expect(check(gateOf(run, []))).rejects.toMatchObject({ check: { outcome: 'refused', detail: expect.stringContaining('runs no precondition commands') } });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses an enabled precondition left without an argv', async () => {
    const legacy = add('legacy', [TRUE]);
    db.prepare(`UPDATE preconditions SET argv = '[]' WHERE id = ?`).run(legacy.id);

    await expect(check(gateOf(runnerOf({})))).rejects.toMatchObject({ check: { outcome: 'refused', detail: expect.stringContaining('no argv') } });
  });

  it('reuses a result within its time to live, runs again after it, and at once after an edit', async () => {
    const ready = add('ready', [TRUE]);
    const run = runnerOf({});
    const gate = gateOf(run);

    await check(gate);
    await check(gate);
    expect(run).toHaveBeenCalledTimes(1);
    expect(audited()).toHaveLength(1);

    clock += 1_000;
    await check(gate);
    expect(run).toHaveBeenCalledTimes(2);

    db.prepare(`UPDATE preconditions SET updated_at = '2026-12-02T00:00:00.000Z' WHERE id = ?`).run(ready.id);
    await check(gate);
    expect(run).toHaveBeenCalledTimes(3);
    expect(audited()).toHaveLength(3);
  });

  it('reuses a failure within its time to live too, so a burst of invocations starts the program once', async () => {
    add('down', [FALSE]);
    const run = runnerOf({ [FALSE]: failed });
    const gate = gateOf(run);

    const outcomes = await Promise.allSettled([check(gate), check(gate), check(gate)]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('ExecutableAllowList', () => {
  it('allows exactly the listed absolute paths, never a bare name', () => {
    const list = ExecutableAllowList.of([TRUE]);
    expect(list.refusalOf(TRUE)).toBeNull();
    expect(list.refusalOf('true')).toMatch(/not a program the operator allowed/);
    expect(list.refusalOf('/usr/bin/../bin/true')).toMatch(/not a program the operator allowed/);
  });

  it('is disabled when empty, refusing every program', () => {
    const list = ExecutableAllowList.of([]);
    expect(list.enabled).toBe(false);
    expect(list.refusalOf(TRUE)).toMatch(/runs no precondition commands/);
  });

  it('rejects a relative or unnormalized path, naming the variable', () => {
    expect(() => ExecutableAllowList.of(['bin/true'])).toThrow(/PROMPTSHEON_PRECONDITION_EXECUTABLES/);
    expect(() => ExecutableAllowList.of(['/usr/bin/../bin/true'])).toThrow(/PROMPTSHEON_PRECONDITION_EXECUTABLES/);
  });
});
