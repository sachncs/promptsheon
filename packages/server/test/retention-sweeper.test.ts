import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/index.js';
import { z } from 'zod';
import { RETENTION_SWEEPER_ACTOR, RETENTION_SWEPT_ACTION, RetentionSweeper } from '../src/scheduler/retention-sweeper.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';

/** Org A keeps 30 days and has one old eval result, review and evidence record; org B keeps the default and has nothing old. */
async function seededDb(): Promise<{ db: Database.Database; evidence: EvidenceRepo }> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  await runMigrations(db);
  db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-b', 'B', 'b', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('user-a', 'org-a', 'a@example.com', 'A', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws-a', 'org-a', 'A', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws-b', 'org-b', 'B', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('project-a', 'ws-a', 'A', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('project-b', 'ws-b', 'B', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap-a', 'project-a', 'A', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap-b', 'project-b', 'B', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at, created_by) VALUES ('release-a', 'cap-a', 1, '{}', 'prod', 'active', CURRENT_TIMESTAMP, 'user-a')`).run();
  db.prepare(`INSERT INTO datasets (id, capability_id, name, description, created_at, updated_at) VALUES ('dataset-a', 'cap-a', 'A', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO eval_suites (id, capability_id, name, created_by, created_at, updated_at) VALUES ('suite-a', 'cap-a', 'A', 'user-a', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
  db.prepare(`INSERT INTO system_config (key, value, updated_by) VALUES ('org.retention.days.org-a', '30', 'system')`).run();
  db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at) VALUES ('run-old', 'release-a', 'dataset-a', 'test', 'passed', '2020-01-01T00:00:00.000Z')`).run();
  db.prepare(`INSERT INTO eval_results (id, run_id, seq, actual) VALUES ('result-old', 'run-old', 1, '{}')`).run();
  db.prepare(`INSERT INTO human_review_queue (id, case_id, suite_id, submitted_at) VALUES ('review-old', 'case-a', 'suite-a', '2020-01-01T00:00:00.000Z')`).run();
  const evidence = new EvidenceRepo(db);
  evidence.append({ eventType: 'error.observed', organizationId: 'org-a', correlationId: 'corr-a', occurredAt: '2020-01-01T00:00:00.000Z', payload: {} });
  return { db, evidence };
}

const NOW = new Date('2026-01-01T00:00:00.000Z');
const remaining = (db: Database.Database) => ['eval_results', 'human_review_queue', 'evidence_records']
  .map((table) => z.object({ count: z.number() }).parse(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).count);

describe('RetentionSweeper', () => {
  it('uses each organization retention policy and keeps newer rows', async () => {
    const { db, evidence } = await seededDb();
    const auditEntries: unknown[] = [];
    const sweeper = new RetentionSweeper(db, { append: (entry) => auditEntries.push(entry) }, () => NOW, evidence);
    const results = sweeper.sweepOnce('org-a');

    expect(results).toEqual([
      { table: 'eval_results', deletedRows: 1, cutoff: '2025-12-02T00:00:00.000Z' },
      { table: 'human_review_queue', deletedRows: 1, cutoff: '2025-12-02T00:00:00.000Z' },
      { table: 'evidence_records', deletedRows: 1, cutoff: '2025-12-02T00:00:00.000Z' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM eval_results').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM human_review_queue').get()).toEqual({ count: 0 });
    expect(auditEntries).toHaveLength(1);
    db.close();
  });

  it('records what a scheduled sweep deletes as one settled platform decision per organization', async () => {
    const { db, evidence } = await seededDb();
    const decisions = new DecisionStore(db);
    const governor = new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) });
    const sweeper = new RetentionSweeper(db, { append: () => undefined }, () => NOW, evidence, undefined, governor);

    // The sweep the schedule runs at once on start.
    sweeper.start(60 * 60 * 1000);
    sweeper.stop();

    expect(remaining(db)).toEqual([0, 0, 0]);
    expect(decisions.list('org-a', { limit: 10 })).toEqual([expect.objectContaining({
      actorKind: 'platform', actorId: RETENTION_SWEEPER_ACTOR, action: RETENTION_SWEPT_ACTION, subjectKind: 'organization', subjectId: 'org-a',
      evidence: {
        retentionDays: 30, cutoff: '2025-12-02T00:00:00.000Z',
        outcome: { status: 'deleted', swept: [{ table: 'eval_results', deletedRows: 1 }, { table: 'human_review_queue', deletedRows: 1 }, { table: 'evidence_records', deletedRows: 1 }] },
      },
    })]);
    // An organization the sweep deleted nothing of gets no decision.
    expect(decisions.list('org-b', { limit: 10 })).toEqual([]);
    db.close();
  });

  it('deletes nothing when the decision of a scheduled sweep cannot be recorded', async () => {
    const { db, evidence } = await seededDb();
    const failing = { recordScheduled: () => { throw new Error('decision store unavailable'); } };
    const sweeper = new RetentionSweeper(db, { append: () => undefined }, () => NOW, evidence, undefined, failing);

    expect(() => sweeper.sweepScheduled()).toThrow('decision store unavailable');

    expect(remaining(db)).toEqual([1, 1, 1]);
    db.close();
  });

  it('records no platform decision for a sweep a person asked for', async () => {
    const { db, evidence } = await seededDb();
    const decisions = new DecisionStore(db);
    const governor = new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) });

    new RetentionSweeper(db, { append: () => undefined }, () => NOW, evidence, undefined, governor).sweepOnce('org-a');

    expect(remaining(db)).toEqual([0, 0, 0]);
    expect(decisions.list('org-a', { limit: 10 })).toEqual([]);
    db.close();
  });
  it('deletes old suite run trials, graded and supplied, within the organization, and marks every run whose results it deleted', async () => {
    const { db, evidence } = await seededDb();
    db.prepare(`INSERT INTO eval_suites (id, capability_id, name, created_by, created_at, updated_at) VALUES ('suite-b', 'cap-b', 'B', 'user-a', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
    const suiteRun = (id: string, suiteId: string, startedAt: string, graded: number, supplied: boolean) => {
      db.prepare(`INSERT OR IGNORE INTO eval_suite_versions (id, suite_id, version, created_by) VALUES (?, ?, 1, 'user-a')`).run(`${suiteId}-v1`, suiteId);
      db.prepare(`INSERT INTO eval_suite_runs (id, suite_id, suite_version_id, n, k, status, started_at) VALUES (?, ?, ?, 2, 1, 'interrupted', ?)`)
        .run(id, suiteId, `${suiteId}-v1`, startedAt);
      for (let seq = 0; seq < graded; seq++) {
        db.prepare(`INSERT INTO eval_suite_trial_results (id, run_id, seq, case_id, passed, weighted_score, trial_json, grader_result_json) VALUES (?, ?, ?, 'c', 1, 1, '{}', '{}')`)
          .run(`${id}-t${seq}`, id, seq);
      }
      if (supplied) db.prepare(`INSERT INTO eval_suite_run_supplied_trials (run_id, trials_json) VALUES (?, '[]')`).run(id);
    };
    suiteRun('suite-run-old', 'suite-a', '2020-01-01T00:00:00.000Z', 2, true);
    suiteRun('suite-run-new', 'suite-a', '2025-12-30T00:00:00.000Z', 1, true);
    suiteRun('suite-run-ungraded', 'suite-a', '2020-01-01T00:00:00.000Z', 0, false);
    // Older than any retention, but another organization's: a sweep of org-a never reaches it.
    suiteRun('suite-run-other-org', 'suite-b', '2020-01-01T00:00:00.000Z', 1, true);
    db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, started_at) VALUES ('run-empty', 'release-a', 'dataset-a', 'test', '2020-01-01T00:00:00.000Z')`).run();

    const results = new RetentionSweeper(db, { append: () => undefined }, () => NOW, evidence).sweepOnce('org-a');

    const cutoff = '2025-12-02T00:00:00.000Z';
    expect(results).toEqual(expect.arrayContaining([
      { table: 'eval_suite_trial_results', deletedRows: 2, cutoff },
      { table: 'eval_suite_run_supplied_trials', deletedRows: 1, cutoff },
    ]));
    const runsOf = (table: string, column: string) => (db.prepare(`SELECT DISTINCT ${column} AS id FROM ${table} ORDER BY ${column}`).all() as Array<{ id: string }>).map((row) => row.id);
    expect(runsOf('eval_suite_trial_results', 'run_id')).toEqual(['suite-run-new', 'suite-run-other-org']);
    expect(runsOf('eval_suite_run_supplied_trials', 'run_id')).toEqual(['suite-run-new', 'suite-run-other-org']);
    const purged = (table: string) => (db.prepare(`SELECT id FROM ${table} WHERE results_purged_at IS NOT NULL ORDER BY id`).all() as Array<{ id: string }>).map((row) => row.id);
    // Only the runs that lost results are marked: not a run with none, a newer one or another organization's.
    expect(purged('eval_suite_runs')).toEqual(['suite-run-old']);
    expect(purged('eval_runs')).toEqual(['run-old']);
    expect(db.prepare(`SELECT results_purged_at FROM eval_runs WHERE id = 'run-old'`).get()).toEqual({ results_purged_at: NOW.toISOString() });
    // The runs themselves are kept.
    expect(db.prepare('SELECT COUNT(*) AS count FROM eval_suite_runs').get()).toEqual({ count: 4 });
    db.close();
  });

  it('keeps what a running run scored, however long ago it started, and clears it at the first sweep after the run ends', async () => {
    const { db, evidence } = await seededDb();
    db.prepare(`INSERT INTO eval_suite_versions (id, suite_id, version, created_by) VALUES ('suite-a-v1', 'suite-a', 1, 'user-a')`).run();
    // Both started before the horizon: a resumed suite run keeps its first start, and an eval run can outlive its start.
    db.prepare(`INSERT INTO eval_suite_runs (id, suite_id, suite_version_id, n, k, status, started_at) VALUES ('suite-run-resumed', 'suite-a', 'suite-a-v1', 2, 1, 'running', '2020-01-01T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO eval_suite_trial_results (id, run_id, seq, case_id, passed, weighted_score, trial_json, grader_result_json) VALUES ('t0', 'suite-run-resumed', 0, 'c', 1, 1, '{}', '{}')`).run();
    db.prepare(`INSERT INTO eval_suite_run_supplied_trials (run_id, trials_json) VALUES ('suite-run-resumed', '[]')`).run();
    db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at) VALUES ('run-long', 'release-a', 'dataset-a', 'test', 'running', '2020-01-01T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO eval_results (id, run_id, seq, actual) VALUES ('result-long', 'run-long', 1, '{}')`).run();
    const sweeper = new RetentionSweeper(db, { append: () => undefined }, () => NOW, evidence);
    const count = (table: string, runId: string) => z.object({ count: z.number() }).parse(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE run_id = ?`).get(runId)).count;
    const purgedAt = (table: string, id: string) => db.prepare(`SELECT results_purged_at AS at FROM ${table} WHERE id = ?`).get(id);

    sweeper.sweepOnce('org-a');
    expect([count('eval_suite_trial_results', 'suite-run-resumed'), count('eval_suite_run_supplied_trials', 'suite-run-resumed'), count('eval_results', 'run-long')]).toEqual([1, 1, 1]);
    expect(purgedAt('eval_suite_runs', 'suite-run-resumed')).toEqual({ at: null });
    expect(purgedAt('eval_runs', 'run-long')).toEqual({ at: null });
    // The ended run beside them was swept as before.
    expect(purgedAt('eval_runs', 'run-old')).toEqual({ at: NOW.toISOString() });

    db.prepare(`UPDATE eval_suite_runs SET status = 'interrupted' WHERE id = 'suite-run-resumed'`).run();
    db.prepare(`UPDATE eval_runs SET status = 'passed' WHERE id = 'run-long'`).run();
    sweeper.sweepOnce('org-a');
    expect([count('eval_suite_trial_results', 'suite-run-resumed'), count('eval_suite_run_supplied_trials', 'suite-run-resumed'), count('eval_results', 'run-long')]).toEqual([0, 0, 0]);
    expect(purgedAt('eval_suite_runs', 'suite-run-resumed')).toEqual({ at: NOW.toISOString() });
    expect(purgedAt('eval_runs', 'run-long')).toEqual({ at: NOW.toISOString() });
    db.close();
  });

  it('logs a scheduled sweep that fails instead of throwing it out of the timer', async () => {
    const db = new Database(':memory:');
    await runMigrations(db);
    // A closed database fails every statement, as a lock held past the busy timeout or a full disk would.
    db.close();
    const failures: Array<Record<string, unknown>> = [];
    const sweeper = new RetentionSweeper(db, { append: () => undefined }, () => new Date(), undefined, { error: (data) => { failures.push(data); } });
    expect(() => sweeper.start(5)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    sweeper.stop();
    // The sweep at start and the ones the timer ran were each logged; none escaped.
    expect(failures.length).toBeGreaterThan(1);
  });
});

describe('RetentionSweeper under a refused audit write', () => {
  it('deletes nothing when the entry recording the sweep cannot be written, so a retried sweep is audited', async () => {
    const { db, evidence } = await seededDb();
    const refusing = { append: () => { throw new Database.SqliteError('database is locked', 'SQLITE_BUSY'); } };
    expect(() => new RetentionSweeper(db, refusing, () => NOW, evidence).sweepOnce('org-a')).toThrow('database is locked');
    expect(remaining(db)).toEqual([1, 1, 1]);

    const audit = new AuditChain(db);
    expect(new RetentionSweeper(db, audit, () => NOW, evidence).sweepOnce('org-a')).toHaveLength(3);
    expect(remaining(db)).toEqual([0, 0, 0]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM audit_entries WHERE action = 'org.retention.swept'").get()).toEqual({ count: 1 });
    db.close();
  });
});
