import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory, type MigrationSql } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const RETIRE_SIMULATOR_MIGRATION = 80;
const NOW = '2026-01-01T00:00:00.000Z';

function loadMigrations(): MigrationSql[] {
  return loadMigrationsFromDirectory(MIGRATIONS_DIR);
}

describe('Migration 080 (retire simulator)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrations().filter((m) => m.version < RETIRE_SIMULATOR_MIGRATION));
  });

  afterEach(() => db.close());

  function setSetting(key: string, value: unknown): void {
    db.prepare("INSERT OR REPLACE INTO system_config (key, value, updated_by) VALUES (?, ?, 'admin')").run(key, JSON.stringify(value));
  }

  function setting(key: string): unknown {
    return db.prepare('SELECT value, tombstone FROM system_config WHERE key = ?').get(key);
  }

  function seedProposal(id: string, authorType: string, authorId: string): void {
    db.prepare(`INSERT INTO mutation_proposals (id, organization_id, source_hash, mutation_kind, changes_json, rationale,
        expected_outcome, author_type, author_id, risk, confidence, created_at, updated_at)
      VALUES (?, 'org-a', 'src', 'prompt', ?, 'why', 'better', ?, ?, 'low', 0.5, ?, ?)`)
      .run(id, JSON.stringify({ id }), authorType, authorId, NOW, NOW);
  }

  function proposalAuthor(id: string): unknown {
    return db.prepare('SELECT author_type, author_id, created_at, updated_at FROM mutation_proposals WHERE id = ?').get(id);
  }

  it('tombstones stored settings that name the simulator, so onboarding asks for a real provider', () => {
    setSetting('llm.provider', 'simulated');
    setSetting('llm.model', 'promptsheon-simulator');

    applyMigrations(db, loadMigrations());

    expect(setting('llm.provider')).toEqual({ value: 'null', tombstone: 1 });
    expect(setting('llm.model')).toEqual({ value: 'null', tombstone: 1 });
  });

  it('keeps stored settings that name a real provider', () => {
    setSetting('llm.provider', 'anthropic');
    setSetting('llm.model', 'claude-haiku-5-5');

    applyMigrations(db, loadMigrations());

    expect(setting('llm.provider')).toEqual({ value: '"anthropic"', tombstone: 0 });
    expect(setting('llm.model')).toEqual({ value: '"claude-haiku-5-5"', tombstone: 0 });
  });

  it("reattributes simulator-authored proposals to 'system' and keeps every other author", () => {
    seedProposal('p-sim', 'simulator', 'local-simulator');
    seedProposal('p-human', 'human', 'user-1');
    seedProposal('p-system', 'system', 'goal-evolver');

    applyMigrations(db, loadMigrations());

    expect(proposalAuthor('p-sim')).toEqual({ author_type: 'system', author_id: 'goal-evolver', created_at: NOW, updated_at: NOW });
    expect(proposalAuthor('p-human')).toEqual({ author_type: 'human', author_id: 'user-1', created_at: NOW, updated_at: NOW });
    expect(proposalAuthor('p-system')).toEqual({ author_type: 'system', author_id: 'goal-evolver', created_at: NOW, updated_at: NOW });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it("refuses a new 'simulator' author", () => {
    applyMigrations(db, loadMigrations());

    expect(() => seedProposal('p-new', 'simulator', 'x')).toThrow(/CHECK/);
  });

  it('keeps the proposal indexes and the updated_at trigger', () => {
    seedProposal('p-1', 'human', 'user-1');

    applyMigrations(db, loadMigrations());
    db.prepare("UPDATE mutation_proposals SET status = 'approved' WHERE id = 'p-1'").run();

    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mutation_proposals' AND name LIKE 'idx_%' ORDER BY name").all();
    expect(indexes).toEqual([
      { name: 'idx_mutation_proposals_org_status' },
      { name: 'idx_mutation_proposals_promoted_release' },
      { name: 'idx_mutation_proposals_source' },
    ]);
    expect((proposalAuthor('p-1') as { updated_at: string }).updated_at).not.toBe(NOW);
  });
});
