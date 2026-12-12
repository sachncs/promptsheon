import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { migrateToLatest } from './tenancy-fixtures.js';

const ORG = 'org-vault-race';
const SECRET = 'deploy-token';

/**
 * Re-encryption after a key rotation, with a second connection to the same
 * file standing in for another server process that sets a secret meanwhile.
 */
describe('VaultRepo.reencryptAllFromKey with a concurrent writer', () => {
  let dir: string;
  let primary: Database.Database;
  let other: Database.Database;
  let vault: VaultRepo;
  let otherVault: VaultRepo;
  let fromFingerprint: string;
  let toFingerprint: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vault-reencrypt-'));
    const file = join(dir, 'vault.db');
    primary = new Database(file);
    primary.pragma('journal_mode = WAL');
    migrateToLatest(primary);
    primary.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Race', 'race', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(ORG);
    const user = primary.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')");
    user.run('admin', 'admin@race.test', 'Admin');
    user.run('other-admin', 'other@race.test', 'Other admin');
    vault = new VaultRepo(primary, new LocalKms(primary));
    vault.set(ORG, SECRET, 'before-rotation', 'admin');
    fromFingerprint = vault.listKeyring().find((key) => key.active)!.fingerprint;
    toFingerprint = vault.rotate(fromFingerprint, 'next').fingerprint;

    other = new Database(file);
    // The other process gives up at once rather than waiting out the lock, so a held lock shows as a refusal.
    other.pragma('busy_timeout = 0');
    otherVault = new VaultRepo(other, new LocalKms(other));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    other.close();
    primary.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a secret set by another process just before the rewrite began instead of restoring the value it replaced', () => {
    const transaction = primary.transaction.bind(primary);
    vi.spyOn(primary, 'transaction').mockImplementationOnce((work) => {
      // Lands after the re-encryption was asked for and before its transaction starts.
      otherVault.set(ORG, SECRET, 'set-during-rotation', 'other-admin');
      return transaction(work);
    });

    vault.reencryptAllFromKey(fromFingerprint, toFingerprint);

    expect(vault.resolve(ORG, SECRET)).toBe('set-during-rotation');
    expect(vault.list(ORG)[0]?.fingerprint).toBe(toFingerprint);
  });

  it('holds the write lock from the read, so another process cannot set a secret while the rows are rewritten', () => {
    const prepare = primary.prepare.bind(primary);
    let concurrentWrite: unknown = 'not attempted';
    vi.spyOn(primary, 'prepare').mockImplementation((sql: string) => {
      if (sql.startsWith('UPDATE vault_secrets SET ciphertext') && concurrentWrite === 'not attempted') {
        try {
          otherVault.set(ORG, SECRET, 'set-during-rotation', 'other-admin');
          concurrentWrite = 'committed';
        } catch (error) {
          concurrentWrite = error instanceof Database.SqliteError ? error.code : error;
        }
      }
      return prepare(sql);
    });

    expect(vault.reencryptAllFromKey(fromFingerprint, toFingerprint)).toBe(1);

    // The other process was told the database is busy, so it retries afterwards rather than being silently overwritten.
    expect(concurrentWrite).toBe('SQLITE_BUSY');
    expect(vault.resolve(ORG, SECRET)).toBe('before-rotation');
    otherVault.set(ORG, SECRET, 'set-after-rotation', 'other-admin');
    expect(vault.resolve(ORG, SECRET)).toBe('set-after-rotation');
  });
});
