import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { migrateToLatest } from './tenancy-fixtures.js';

/** Bytes of the AES-GCM nonce at the start of a sealed value. */
const IV_BYTES = 12;

describe('VaultRepo.unseal', () => {
  let db: Database.Database;
  let vault: VaultRepo;

  beforeEach(() => {
    db = new Database(':memory:');
    migrateToLatest(db);
    vault = new VaultRepo(db, new LocalKms(db));
  });

  afterEach(() => db.close());

  it('opens what it sealed', () => {
    expect(vault.unseal(vault.seal('deploy-token'))).toBe('deploy-token');
  });

  it('refuses a sealed value cut down to a short authentication tag, which GCM would otherwise accept', () => {
    const sealed = vault.seal('');
    const separator = sealed.lastIndexOf(':');
    const blob = Buffer.from(sealed.slice(separator + 1), 'base64');
    // The nonce and the first four bytes of the tag: a 32-bit check in place of a 128-bit one.
    const truncated = `${sealed.slice(0, separator + 1)}${blob.subarray(0, IV_BYTES + 4).toString('base64')}`;
    expect(() => vault.unseal(truncated)).toThrow();
  });
});
