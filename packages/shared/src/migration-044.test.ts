import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const DRAFTS_MIGRATION = 44;

function loadMigrations(): MigrationSql[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({
      version: Number.parseInt(file.slice(0, 3), 10),
      name: file,
      up: readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'),
    }))
    .sort((a, b) => a.version - b.version);
}

describe('Migration 044 (manifest drafts)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrations().filter((m) => m.version < DRAFTS_MIGRATION));
  });

  afterEach(() => db.close());

  it('keeps every manifest that existed before the table was rebuilt', () => {
    db.exec(`
      INSERT INTO workspaces (id, name, organization, created_at, updated_at)
        VALUES ('ws-1', 'Workspace', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
        VALUES ('project-1', 'ws-1', 'Project', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
        VALUES ('cap-1', 'project-1', 'Capability', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    db.prepare(`
      INSERT INTO manifest_dag (id, capability_id, version, manifest_hash, goal, manifest_json, created_at)
      VALUES ('manifest-1', 'cap-1', 1, 'hash-1', 'answer questions', '{"nodes":[]}', '2026-01-01T00:00:00Z')
    `).run();

    applyMigrations(db, loadMigrations().filter((m) => m.version <= DRAFTS_MIGRATION));

    expect(db.prepare('SELECT id, capability_id, manifest_hash, goal, manifest_json FROM manifest_dag').all()).toEqual([
      { id: 'manifest-1', capability_id: 'cap-1', manifest_hash: 'hash-1', goal: 'answer questions', manifest_json: '{"nodes":[]}' },
    ]);
  });
});
