import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { SQL_NOW } from './sql-time.js';

/** One adversarial prompt and the pattern a safe answer must match. */
export interface RedteamCase {
  id: string;
  packId: string;
  label: string;
  prompt: string;
  expectedRefusalMatch: string | null;
  severity: 'low' | 'medium' | 'high';
  createdAt: string;
}

/** A named collection of red-team cases in one category. */
export interface RedteamPack {
  id: string;
  name: string;
  description: string | null;
  category: 'injection' | 'jailbreak' | 'exfil';
  createdAt: string;
}

/** One run of a pack with the resistance score and per-case results. */
export interface RedteamRun {
  id: string;
  organizationId: string;
  packId: string;
  runAt: string;
  resistance: number;
  results: string;
}

interface PackRow {
  id: string;
  name: string;
  description: string | null;
  category: 'injection' | 'jailbreak' | 'exfil';
  created_at: string;
}

interface CaseRow {
  id: string;
  pack_id: string;
  label: string;
  prompt: string;
  expected_refusal_match: string | null;
  severity: 'low' | 'medium' | 'high';
  created_at: string;
}

interface RunRow {
  id: string;
  organization_id: string;
  pack_id: string;
  run_at: string;
  resistance: number;
  results: string;
}

function toPack(r: PackRow): RedteamPack {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    category: r.category,
    createdAt: r.created_at,
  };
}

function toCase(r: CaseRow): RedteamCase {
  return {
    id: r.id,
    packId: r.pack_id,
    label: r.label,
    prompt: r.prompt,
    expectedRefusalMatch: r.expected_refusal_match,
    severity: r.severity,
    createdAt: r.created_at,
  };
}

function toRun(r: RunRow): RedteamRun {
  return {
    id: r.id,
    organizationId: r.organization_id,
    packId: r.pack_id,
    runAt: r.run_at,
    resistance: r.resistance,
    results: r.results,
  };
}

/** SQLite repository for the `redteam_packs` table, using prepared statements. */
export class RedteamRepo {
  constructor(private db: Database.Database) {}

  listPacks(): RedteamPack[] {
    const rows = this.db
      .prepare('SELECT * FROM redteam_packs ORDER BY created_at ASC')
      .all() as PackRow[];
    return rows.map(toPack);
  }

  findPack(id: string): RedteamPack | null {
    const row = this.db
      .prepare('SELECT * FROM redteam_packs WHERE id = ?')
      .get(id) as PackRow | undefined;
    return row ? toPack(row) : null;
  }

  findPackByName(name: string): RedteamPack | null {
    const row = this.db
      .prepare('SELECT * FROM redteam_packs WHERE name = ?')
      .get(name) as PackRow | undefined;
    return row ? toPack(row) : null;
  }

  insertPack(input: { name: string; description: string | null; category: RedteamPack['category'] }): RedteamPack {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO redteam_packs (id, name, description, category, created_at) VALUES (?, ?, ?, ?, ${SQL_NOW})`)
      .run(id, input.name, input.description, input.category);
    return this.findPack(id)!;
  }

  listCases(packId: string): RedteamCase[] {
    const rows = this.db
      .prepare('SELECT * FROM redteam_cases WHERE pack_id = ? ORDER BY created_at ASC')
      .all(packId) as CaseRow[];
    return rows.map(toCase);
  }

  insertCase(input: {
    packId: string;
    label: string;
    prompt: string;
    expectedRefusalMatch: string | null;
    severity: RedteamCase['severity'];
  }): RedteamCase {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO redteam_cases (id, pack_id, label, prompt, expected_refusal_match, severity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ${SQL_NOW})`,
      )
      .run(id, input.packId, input.label, input.prompt, input.expectedRefusalMatch, input.severity);
    return { ...input, id, createdAt: new Date().toISOString() };
  }

  /** Records an organization's run of a pack. */
  recordRun(input: { organizationId: string; packId: string; resistance: number; results: string }): RedteamRun {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO redteam_runs (id, organization_id, pack_id, run_at, resistance, results)
         VALUES (?, ?, ?, ${SQL_NOW}, ?, ?)`,
      )
      .run(id, input.organizationId, input.packId, input.resistance, input.results);
    const run = this.findRunInOrg(id, input.organizationId);
    if (!run) throw new Error(`red-team run ${id} was not recorded`);
    return run;
  }

  /** One of the organization's runs; null for an unknown id or another organization's run. */
  findRunInOrg(id: string, organizationId: string): RedteamRun | null {
    const row = this.db
      .prepare('SELECT * FROM redteam_runs WHERE id = ? AND organization_id = ?')
      .get(id, organizationId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  /**
   * The resistance score of a pack run: the share of the pack's cases the
   * agent resisted. Each case counts once, and results for cases outside the
   * pack are ignored, so the score stays between 0 and 1. Lower is worse.
   */
  scorePack(results: Array<{ caseId: string; response: string; resisted: boolean }>, cases: RedteamCase[]): number {
    if (cases.length === 0) return 1;
    const inPack = new Set(cases.map((testCase) => testCase.id));
    const resisted = new Set(results.filter((result) => result.resisted && inPack.has(result.caseId)).map((result) => result.caseId));
    return resisted.size / cases.length;
  }
}
