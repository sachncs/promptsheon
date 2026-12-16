import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from '@promptsheon/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreconditionRepo } from '../src/repos/precondition.js';
import { seedOrg, type SeededOrg } from './helpers/member-app.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
/** The migration that added argv; rows written before it carry only a command line. */
const ARGV_MIGRATION = 133;

/**
 * Preconditions written before they ran without a shell: migration 133 adds
 * their argv column empty, and the server splits each command line at
 * startup. A line that splits keeps its state; one that needed a shell is
 * disabled with the reason as its last check.
 */
describe('precondition argv migration', () => {
  let db: Database.Database;
  let org: SeededOrg;
  const migrations = loadMigrationsFromDirectory(MIGRATIONS_DIR);

  const legacy = (id: string, command: string, enabled = 1) =>
    db.prepare(`INSERT INTO preconditions (id, capability_id, name, command, timeout_sec, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, 30, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(id, org.capabilityId, `check ${id}`, command, enabled);

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations.filter((migration) => migration.version < ARGV_MIGRATION));
    org = seedOrg(db, 1);
    legacy('plain', 'pg_isready -h db.internal');
    legacy('quoted', `/usr/bin/test -f '/srv/ready flag'`);
    legacy('piped', 'curl -s http://x | grep ok');
    legacy('variable', 'pg_isready -h $DB_HOST');
    legacy('off', 'make check', 0);
    applyMigrations(db, migrations);
  });

  afterEach(() => db.close());

  it('leaves existing rows unconverted until the server splits them', () => {
    expect(db.prepare('SELECT COUNT(*) AS count FROM preconditions WHERE argv IS NULL').get()).toEqual({ count: 5 });
  });

  it('gives each command that splits its argv, keeping whether it is enabled', () => {
    const repo = new PreconditionRepo(db);

    const conversion = repo.convertLegacyCommands();

    expect(conversion.converted).toBe(3);
    expect(repo.findByIdInOrg('plain', org.orgId)).toMatchObject({ argv: ['pg_isready', '-h', 'db.internal'], enabled: true, lastCheck: null });
    expect(repo.findByIdInOrg('quoted', org.orgId)).toMatchObject({ argv: ['/usr/bin/test', '-f', '/srv/ready flag'], command: `/usr/bin/test -f '/srv/ready flag'`, enabled: true });
    expect(repo.findByIdInOrg('off', org.orgId)).toMatchObject({ argv: ['make', 'check'], enabled: false });
  });

  it('disables each command that needed a shell, keeps it as typed and says why', () => {
    const repo = new PreconditionRepo(db);

    const conversion = repo.convertLegacyCommands();

    expect(conversion.disabled.map(({ id }) => id).sort()).toEqual(['piped', 'variable']);
    const piped = repo.findByIdInOrg('piped', org.orgId);
    expect(piped).toMatchObject({ argv: [], command: 'curl -s http://x | grep ok', enabled: false });
    expect(piped?.lastCheck).toMatchObject({ outcome: 'refused', detail: expect.stringMatching(/without a shell: .*"\|"/) });
  });

  it('converts each row once: a second pass finds nothing to do', () => {
    const repo = new PreconditionRepo(db);
    repo.convertLegacyCommands();
    const before = db.prepare('SELECT * FROM preconditions ORDER BY id').all();

    expect(repo.convertLegacyCommands()).toEqual({ converted: 0, disabled: [] });
    expect(db.prepare('SELECT * FROM preconditions ORDER BY id').all()).toEqual(before);
  });
});
