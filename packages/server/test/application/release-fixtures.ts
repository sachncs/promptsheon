import type Database from 'better-sqlite3';
import type { Release, EvalRunSource, EvalRunStatus } from '@promptsheon/shared';
import { ReleaseRepo } from '../../src/repos/release.js';

const STAMP = '2026-01-01T00:00:00Z';

/** Inserts a workspace, project, capability and dataset owned by `orgId`. */
export function seedCapability(db: Database.Database, orgId: string, capabilityId: string): { datasetId: string } {
  db.prepare(`INSERT OR IGNORE INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, ?, ?)`).run(`ws-${orgId}`, orgId, STAMP, STAMP);
  db.prepare(`INSERT OR IGNORE INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', ?, ?)`).run(`proj-${orgId}`, `ws-${orgId}`, STAMP, STAMP);
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', ?, ?)`).run(capabilityId, `proj-${orgId}`, STAMP, STAMP);
  const datasetId = `ds-${capabilityId}`;
  db.prepare(`INSERT INTO datasets (id, capability_id, name, description, created_at, updated_at) VALUES (?, ?, 'D', '', ?, ?)`).run(datasetId, capabilityId, STAMP, STAMP);
  return { datasetId };
}

/** The organization owning `capabilityId` through its project's workspace, as {@link seedCapability} wires it. */
export function organizationOfCapability(db: Database.Database, capabilityId: string): string {
  const row = db.prepare(
    `SELECT w.org_id AS orgId FROM capabilities c
     JOIN projects p ON p.id = c.project_id
     JOIN workspaces w ON w.id = p.workspace_id
     WHERE c.id = ?`,
  ).get(capabilityId) as { orgId: string | null } | undefined;
  if (!row?.orgId) throw new Error(`capability ${capabilityId} belongs to no organization`);
  return row.orgId;
}

/** Creates a release and forces it into `status` without running the state machine. */
export function seedRelease(db: Database.Database, capabilityId: string, version: number, status: Release['status'], environment = 'prod'): Release {
  const repo = new ReleaseRepo(db);
  const created = repo.create({
    capabilityId,
    capabilityVersion: version,
    capabilityVersionId: null,
    manifest: JSON.stringify({ version }),
    environment,
    createdBy: 'api',
    canaryPercent: status === 'canary' ? 10 : 0,
  });
  return repo.updateStatusInOrg(created.id, organizationOfCapability(db, capabilityId), status) ?? created;
}

/** Inserts a finished (or running) evaluation run started at `startedAt`, and finished at `finishedAt` when given. */
export function seedEvalRun(
  db: Database.Database,
  input: { id: string; releaseId: string; datasetId: string; status: EvalRunStatus; score: number; startedAt: string; finishedAt?: string; source?: EvalRunSource },
): void {
  // Runs default to the product's own execution of the release, the only kind that can promote it.
  db.prepare(
    `INSERT INTO eval_runs (id, release_id, dataset_id, source, scorer, score, passed, failed, total, status, started_at, finished_at)
     VALUES (?, ?, ?, ?, 'deterministic', ?, 0, 0, 0, ?, ?, ?)`,
  ).run(input.id, input.releaseId, input.datasetId, input.source ?? 'release', input.score, input.status, input.startedAt, input.finishedAt ?? null);
}
