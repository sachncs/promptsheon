import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditReplicationService } from '../src/application/audit-replication-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { registerAuditReportRoutes } from '../src/routes/audit-report.js';
import { registerAuditRoutes } from '../src/routes/audit.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG_A = 'org-a';
const ORG_B = 'org-b';

function seedOrgs(db: Database.Database): void {
  for (const org of [ORG_A, ORG_B]) {
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)').run(org, org, org);
  }
}

function appendIn(audit: AuditChain, organizationId: string, resourceId: string): string {
  return audit.append({ userId: 'system', action: 'test.write', resource: 'thing', details: '{}', resourceKind: 'thing', resourceId, organizationId }).id;
}

/** Rewrites an entry's details behind the chain's back, as someone editing the database file would. */
function tamper(db: Database.Database, entryId: string): void {
  db.exec('DROP TRIGGER IF EXISTS audit_entries_no_update');
  db.prepare(`UPDATE audit_entries SET details = '{"tampered":true}' WHERE id = ?`).run(entryId);
}

/**
 * The public chain check and the report verify the install-wide chain once
 * per chain state rather than on every call, and the public check names a
 * broken entry only to a member of the organization that entry belongs to.
 */
describe('audit chain verification on request paths', () => {
  let db: Database.Database;
  let audit: AuditChain;
  let app: FastifyInstance;
  /** Organization of the caller; null for an anonymous caller. */
  let callerOrg: string | null;

  beforeEach(async () => {
    db = buildTestDb();
    seedOrgs(db);
    audit = new AuditChain(db);
    callerOrg = null;
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      if (callerOrg) request.orgContext = testOrgContext(callerOrg, 'admin');
      done();
    });
    registerAuditRoutes(app, { auditChain: audit, replication: new AuditReplicationService(audit) });
    registerAuditReportRoutes(app, { auditChain: audit });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const verifyChain = () => app.inject({ method: 'GET', url: '/api/audit/verify' });

  it('re-hashes the chain once per chain state, however often it is asked', async () => {
    appendIn(audit, ORG_A, '1');
    const fullScan = vi.spyOn(audit, 'verify');

    for (let i = 0; i < 5; i += 1) expect((await verifyChain()).json()).toEqual({ valid: true });
    expect(fullScan).toHaveBeenCalledTimes(1);

    appendIn(audit, ORG_A, '2');
    expect((await verifyChain()).json()).toEqual({ valid: true });
    expect((await verifyChain()).json()).toEqual({ valid: true });
    expect(fullScan).toHaveBeenCalledTimes(2);
  });

  it('verifies the chain once for repeated reports while it is unchanged', async () => {
    callerOrg = ORG_A;
    appendIn(audit, ORG_A, '1');
    const fullScan = vi.spyOn(audit, 'verify');
    for (let i = 0; i < 3; i += 1) {
      const report = await app.inject({ method: 'GET', url: '/api/audit/report' });
      expect(report.json()).toMatchObject({ chainValid: true });
    }
    expect(fullScan).toHaveBeenCalledTimes(1);
  });

  it('reports a chain broken after an earlier intact check once a new entry is appended', async () => {
    const first = appendIn(audit, ORG_A, '1');
    expect((await verifyChain()).json()).toEqual({ valid: true });
    tamper(db, first);
    appendIn(audit, ORG_A, '2');
    expect((await verifyChain()).json()).toMatchObject({ valid: false });
  });

  it('tells an anonymous caller only that the chain is broken, not where', async () => {
    tamper(db, appendIn(audit, ORG_B, '1'));
    const response = await verifyChain();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ valid: false });
  });

  it("does not name another organization's broken entry to a member", async () => {
    const broken = appendIn(audit, ORG_B, '1');
    tamper(db, broken);

    callerOrg = ORG_A;
    expect((await verifyChain()).json()).toEqual({ valid: false });

    callerOrg = ORG_B;
    expect((await verifyChain()).json()).toEqual({ valid: false, brokenAt: broken });
  });
});

describe('audit chain verification sees a change made by another connection', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audit-verify-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('re-verifies when the database file is edited outside this process connection', () => {
    const file = join(dir, 'audit.db');
    const seed = buildTestDb();
    seedOrgs(seed);
    seed.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    seed.close();
    const db = new Database(file);
    const outsider = new Database(file);
    try {
      const audit = new AuditChain(db);
      const entry = appendIn(audit, ORG_A, '1');
      expect(audit.verifyCurrentHead()).toEqual({ valid: true });
      tamper(outsider, entry);
      expect(audit.verifyCurrentHead()).toEqual({ valid: false, brokenAt: entry });
    } finally {
      outsider.close();
      db.close();
    }
  });
});
