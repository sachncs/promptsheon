import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { CostRollupRepo } from '../src/repos/vault-extras.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');

function migratedDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const migrations = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => ({
      version: parseInt(f.split('_')[0] ?? '0', 10),
      name: f,
      up: readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'),
    }))
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
  applyMigrations(db, migrations);
  return db;
}

function seedCapability(db: Database.Database, orgId: string): string {
  const ts = '2026-01-01T00:00:00Z';
  db.prepare(
    `INSERT INTO orgs (id, name, slug, residency, created_at, updated_at) VALUES (?, ?, ?, 'local', ?, ?)`,
  ).run(orgId, orgId, orgId, ts, ts);
  db.prepare(
    `INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, ?, ?)`,
  ).run(`ws-${orgId}`, orgId, ts, ts);
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', ?, ?)`,
  ).run(`proj-${orgId}`, `ws-${orgId}`, ts, ts);
  db.prepare(
    `INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', ?, ?)`,
  ).run(`cap-${orgId}`, `proj-${orgId}`, ts, ts);
  return `cap-${orgId}`;
}

describe('CostRollupRepo.rollupsForOrg', () => {
  it('returns only the requested organization rollups', () => {
    const db = migratedDb();
    const repo = new CostRollupRepo(db);
    const ledger = new SqliteCostLedger(db);
    ledger.record('org-a', seedCapability(db, 'org-a'), 0.0001);
    ledger.record('org-b', seedCapability(db, 'org-b'), 0.0009);

    const rows = repo.rollupsForOrg('org-a', 30);

    expect(rows.map((r) => r.capabilityId)).toEqual(['cap-org-a']);
    expect(rows[0]?.costMicros).toBe(100);
  });
});
