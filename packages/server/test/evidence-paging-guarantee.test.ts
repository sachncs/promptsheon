import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeEvidenceCursor, EvidenceRepo, type EvidenceRecord } from '../src/repos/evidence.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

const ORG = 'org-1';

function minute(n: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
}

function newRepo(): EvidenceRepo {
  const db = new Database(':memory:');
  applyMigrations(db, migrations);
  return new EvidenceRepo(db);
}

function store(repo: EvidenceRepo, correlationId: string, occurredAt: string): EvidenceRecord {
  return repo.append({ eventType: 'execution.started', organizationId: ORG, correlationId, occurredAt, payload: {} });
}

/** Follows the cursor to the end, running `between` after each page, and returns the correlation ids read. */
function exportAll(repo: EvidenceRepo, limit: number, between: (page: number) => void = () => undefined): string[] {
  const read: string[] = [];
  let cursor: string | null = null;
  let page = 0;
  do {
    const decoded = cursor === null ? undefined : decodeEvidenceCursor(cursor);
    const result = repo.pageByOrganization(ORG, { limit, ...(decoded ? { cursor: decoded } : {}) });
    read.push(...result.items.map((item) => item.correlationId ?? ''));
    cursor = result.nextCursor;
    page += 1;
    between(page);
  } while (cursor !== null);
  return read;
}

describe('the evidence paging guarantee (docs/operations/evidence.md, "Paged evidence exports")', () => {
  it('returns every record stored before the first page exactly once, ties on time included', () => {
    const repo = newRepo();
    const stored: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      stored.push(store(repo, `r${index}`, minute(index % 3)).correlationId ?? '');
    }
    const read = exportAll(repo, 2);
    expect(read).toHaveLength(stored.length);
    expect(new Set(read)).toEqual(new Set(stored));
  });

  it('leaves out a record stored during paging whose time is behind the cursor, and includes one ahead of it', () => {
    const repo = newRepo();
    for (let index = 0; index < 6; index += 1) store(repo, `r${index}`, minute(10 + index));
    // Newest first: page 1 reads minutes 15 and 14, page 2 reads 13 and 12, page 3 reads 11 and 10.
    const read = exportAll(repo, 2, (page) => {
      if (page !== 1) return;
      // Written late by the sink, stamped when the event happened: behind the cursor (minute 14).
      store(repo, 'late-behind', '2026-01-01T00:14:30.000Z');
      // Stamped before anything yet unread: ahead of the cursor, so a later page reads it.
      store(repo, 'late-ahead', minute(5));
    });
    expect(read).not.toContain('late-behind');
    expect(read).toContain('late-ahead');
    expect(read.filter((id) => id.startsWith('r'))).toHaveLength(6);
  });
});
