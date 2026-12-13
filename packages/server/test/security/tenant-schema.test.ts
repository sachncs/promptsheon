import type Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildTestDb } from '../helpers/db.js';
import { scanStatements, unscopedTables, type ScannedStatement, type ScopeRule } from './sql-scan.js';
import { TABLE_CLASSES, type TableClass } from './tenant-tables.js';
import { KNOWN_UNSCOPED_FINDINGS, UNSCOPED_ALLOWLIST, type UnscopedStatementRef } from './tenant-unscoped.js';

/*
 * Structural tenant-isolation checks. The schema half fails when a table appears without a
 * reviewed tenant class, or when a class names a column or foreign key the schema lacks. The SQL
 * half fails when server code prepares a statement that reads, updates or deletes a tenant table
 * without constraining the organization, unless the statement is reviewed in tenant-unscoped.ts.
 */

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface TableListRow {
  name: string;
  type: string;
}

interface ForeignKeyRow {
  table: string;
  from: string;
  to: string | null;
}

/** Tables the classification must cover: everything but SQLite internals, `_migrations` and FTS shadow tables. */
function schemaTables(db: Database.Database): string[] {
  const rows = db.prepare('PRAGMA table_list').all() as TableListRow[];
  return rows
    .filter((row) => row.type !== 'shadow' && !row.name.startsWith('sqlite_') && row.name !== '_migrations')
    .map((row) => row.name)
    .sort();
}

function columnsOf(db: Database.Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_xinfo("${table}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function primaryKeyOf(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; pk: number }>;
  return rows.filter((row) => row.pk > 0).map((row) => row.name);
}

/** Renders a table's path to its organization, e.g. `projects.workspace_id -> workspaces.org_id`. */
function chainOf(table: string, seen: ReadonlySet<string> = new Set()): string {
  const tableClass: TableClass | undefined = TABLE_CLASSES[table];
  if (!tableClass) return `${table}: unclassified`;
  if (tableClass.kind === 'tenant') return `${table}.${tableClass.columns[0]}`;
  if (tableClass.kind !== 'tenant-via-parent') return `${table}: ${tableClass.kind}`;
  if (seen.has(table)) return `${table}: cycle`;
  return `${table}.${tableClass.link.column} -> ${chainOf(tableClass.link.parent, new Set([...seen, table]))}`;
}

function keyOf(file: string, inheritedBy: string | undefined, sql: string): string {
  return `${file}\u0000${inheritedBy ?? ''}\u0000${sql}`;
}

function refKey(ref: UnscopedStatementRef): string {
  const file = ref.at.replace(/:\d+$/, '');
  return keyOf(file, ref.inheritedBy, ref.sql);
}

function describeStatement(statement: ScannedStatement, tables: readonly string[]): string {
  const via = statement.inheritedBy ? ` (inherited by ${statement.inheritedBy})` : '';
  return `${statement.file}:${statement.line}${via} touches ${tables.join(', ')} unscoped:\n    ${statement.sql}`;
}

describe('tenant table classification', () => {
  const db = buildTestDb();
  afterAll(() => db.close());
  const tables = schemaTables(db);

  it('classifies every table in the migrated schema', () => {
    const unclassified = tables.filter((table) => !(table in TABLE_CLASSES));
    expect(unclassified, 'add each new table to tenant-tables.ts with its tenant class').toEqual([]);
  });

  it('classifies no table the schema lacks', () => {
    const missing = Object.keys(TABLE_CLASSES).filter((table) => !tables.includes(table));
    expect(missing, 'remove dropped tables from tenant-tables.ts').toEqual([]);
  });

  it('names organization columns that exist on every tenant table', () => {
    const problems: string[] = [];
    for (const [table, tableClass] of Object.entries(TABLE_CLASSES)) {
      if (tableClass.kind !== 'tenant' || !tables.includes(table)) continue;
      const columns = columnsOf(db, table);
      for (const column of tableClass.columns) {
        if (!columns.has(column)) problems.push(`${table} has no column ${column}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('backs every tenant-via-parent link with real columns and, unless marked logical, a foreign key', () => {
    const problems: string[] = [];
    for (const [table, tableClass] of Object.entries(TABLE_CLASSES)) {
      if (tableClass.kind !== 'tenant-via-parent' || !tables.includes(table)) continue;
      const { link } = tableClass;
      if (!columnsOf(db, table).has(link.column)) problems.push(`${table} has no column ${link.column}`);
      if (!tables.includes(link.parent)) {
        problems.push(`${table} links to missing table ${link.parent}`);
        continue;
      }
      if (!columnsOf(db, link.parent).has(link.parentColumn)) problems.push(`${link.parent} has no column ${link.parentColumn}`);
      if (link.enforced === 'fk') {
        const keys = db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKeyRow[];
        // `to` is null when the foreign key names only the parent table, which means its primary key.
        const pointsAt = (key: ForeignKeyRow): boolean =>
          key.to === link.parentColumn || (key.to === null && primaryKeyOf(db, link.parent).includes(link.parentColumn));
        if (!keys.some((key) => key.table === link.parent && key.from === link.column && pointsAt(key))) {
          problems.push(`${table}.${link.column} has no foreign key to ${link.parent}.${link.parentColumn}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('ends every tenant-via-parent chain at a tenant table', () => {
    const broken = Object.keys(TABLE_CLASSES)
      .filter((table) => TABLE_CLASSES[table]?.kind === 'tenant-via-parent')
      .map((table) => chainOf(table))
      .filter((chain) => !/\.\w+$/.test(chain));
    expect(broken).toEqual([]);
  });
});

describe('tenant-scoped SQL', () => {
  const rules = new Map<string, ScopeRule>();
  for (const [table, tableClass] of Object.entries(TABLE_CLASSES)) {
    if (tableClass.kind === 'tenant') rules.set(table, { scopingColumns: tableClass.columns });
    else if (tableClass.kind === 'tenant-via-parent') rules.set(table, { scopingColumns: [tableClass.link.column] });
  }
  const statements = scanStatements(SERVER_ROOT);
  const unscoped = statements
    .map((statement) => ({ statement, tables: unscopedTables(statement.sql, rules) }))
    .filter((entry) => entry.tables.length > 0);
  const unscopedKeys = new Set(unscoped.map(({ statement }) => keyOf(statement.file, statement.inheritedBy, statement.sql)));
  const reviewed = new Set([...UNSCOPED_ALLOWLIST, ...KNOWN_UNSCOPED_FINDINGS].map(refKey));

  it('finds the statements it is meant to check', () => {
    // A tokenizer regression that found nothing would let every other assertion pass vacuously.
    expect(statements.length).toBeGreaterThan(500);
    expect(unscopedTables('SELECT * FROM projects WHERE id = ?', rules)).toEqual(['projects']);
    expect(unscopedTables('SELECT p.* FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ? AND w.org_id = ?', rules)).toEqual([]);
  });

  it('constrains the organization in every statement on a tenant table, or reviews why not', () => {
    const unreviewed = unscoped
      .filter(({ statement }) => !reviewed.has(keyOf(statement.file, statement.inheritedBy, statement.sql)))
      .map(({ statement, tables }) => describeStatement(statement, tables));
    expect(
      unreviewed,
      'scope these statements by organization, or add them to tenant-unscoped.ts with the reason the caller is safe',
    ).toEqual([]);
  });

  it('keeps no allowlist entry for a statement that is gone or now scoped', () => {
    const stale = UNSCOPED_ALLOWLIST.filter((entry) => !unscopedKeys.has(refKey(entry))).map((entry) => entry.at);
    expect(stale, 'remove these entries from UNSCOPED_ALLOWLIST').toEqual([]);
  });

  it('lists no statement both as allowed and as a finding', () => {
    const findings = new Set(KNOWN_UNSCOPED_FINDINGS.map(refKey));
    expect(UNSCOPED_ALLOWLIST.filter((entry) => findings.has(refKey(entry))).map((entry) => entry.at)).toEqual([]);
  });

  // Expected failures: each finding is a known cross-tenant hole. When a fix scopes the statement,
  // this case fails so the entry is removed and cannot quietly mask a regression later.
  it.each(KNOWN_UNSCOPED_FINDINGS.map((finding) => [finding.at, finding] as const))(
    'known finding %s is still unscoped (remove the entry once fixed)',
    (_at, finding) => {
      expect(unscopedKeys.has(refKey(finding))).toBe(true);
    },
  );
});
