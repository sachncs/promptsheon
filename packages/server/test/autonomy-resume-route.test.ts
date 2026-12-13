import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgRole } from '@promptsheon/shared';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { registerAutonomyRoutes } from '../src/routes/autonomy.js';
import { buildTestDb } from './helpers/db.js';
import { gatedRouteApp, type TestCaller } from './helpers/gated-route-app.js';

/**
 * POST /api/autonomy/resume releases an organization's kill switch and clears
 * any failure backoff. Only its admins may, it reaches no other
 * organization, and each release is a recorded, audited decision.
 */

const ORG = 'org-resume-a';
const OTHER = 'org-resume-b';
const NOW = new Date('2026-06-01T00:00:00.000Z');

let db: Database.Database;
let governor: AutonomyGovernor;
let decisions: DecisionStore;
let caller: TestCaller;
let app: FastifyInstance;

beforeEach(async () => {
  db = buildTestDb();
  // The audit chain files an entry under its user only when that user exists.
  db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('u-admin', 'admin@example.test', 'Admin', ?, ?)").run(NOW.toISOString(), NOW.toISOString());
  decisions = new DecisionStore(db, () => NOW);
  governor = new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false), now: () => NOW });
  caller = { orgId: ORG, role: 'admin', userId: 'u-admin' };
  app = await gatedRouteApp(() => caller, (instance) => registerAutonomyRoutes(instance, { governor, decisions }));
  // Both organizations are halted, and the first one is also backing off after failures.
  governor.setHalted(ORG, 'u-earlier', true, 'incident 42');
  governor.setHalted(OTHER, 'u-other', true, 'their incident');
  decisions.recordOutcome(ORG, false, () => new Date(NOW.getTime() + 60_000));
});

afterEach(async () => {
  await app.close();
  db.close();
});

const resume = (payload: unknown) => app.inject({ method: 'POST', url: '/api/autonomy/resume', payload: payload as Record<string, unknown> });
const resumedEntries = () => db.prepare("SELECT user_id AS userId, organization_id AS organizationId, details FROM audit_entries WHERE action = 'autonomy.resumed' ORDER BY rowid")
  .all() as Array<{ userId: string; organizationId: string; details: string }>;

describe('POST /api/autonomy/resume', () => {
  it('releases the kill switch, clears the backoff and returns the settings', async () => {
    expect(governor.settings(ORG)).toMatchObject({ halted: true, consecutiveFailures: 1, backoffUntil: expect.any(String) });
    const response = await resume({ reason: 'incident 42 resolved' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ halted: false, haltReason: null, consecutiveFailures: 0, backoffUntil: null, updatedBy: 'u-admin' });
    expect(governor.settings(ORG)).toMatchObject({ halted: false, haltReason: null, consecutiveFailures: 0, backoffUntil: null, updatedBy: 'u-admin' });
  });

  it("records the release as the admin's decision, with its reason, and audits it", async () => {
    await resume({ reason: 'incident 42 resolved' });
    const [decision] = decisions.list(ORG, { subjectKind: 'organization', limit: 1 });
    expect(decision).toMatchObject({ action: 'autonomy.resumed', actorKind: 'person', actorId: 'u-admin', subjectId: ORG, reason: 'incident 42 resolved' });
    const entries = resumedEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ userId: 'u-admin', organizationId: ORG });
    expect(JSON.parse(entries[0]?.details ?? '{}')).toMatchObject({ organizationId: ORG, actor: 'person:u-admin', reason: 'incident 42 resolved' });
  });

  it('releases only the caller organization, leaving every other one halted', async () => {
    await resume({ reason: 'ours only' });
    expect(governor.settings(OTHER)).toMatchObject({ halted: true, haltReason: 'their incident' });
    expect(decisions.list(OTHER, { subjectKind: 'organization', limit: 10 }).map((d) => d.action)).not.toContain('autonomy.resumed');
  });

  it('refuses every role below admin with 403 INSUFFICIENT_ROLE and stays halted', async () => {
    for (const role of ['viewer', 'editor', 'approver'] as OrgRole[]) {
      caller = { ...caller, role };
      const response = await resume({ reason: 'let me' });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'INSUFFICIENT_ROLE', message: expect.any(String) } });
    }
    expect(governor.settings(ORG)).toMatchObject({ halted: true, haltReason: 'incident 42' });
    expect(resumedEntries()).toEqual([]);
  });

  it('refuses a missing, blank or unknown-field body with 422 VALIDATION_ERROR and stays halted', async () => {
    for (const payload of [{}, { reason: '   ' }, { reason: 'ok', force: true }, { reason: 'x'.repeat(1001) }]) {
      const response = await resume(payload);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' } });
    }
    expect(governor.settings(ORG)).toMatchObject({ halted: true });
    expect(resumedEntries()).toEqual([]);
  });
});
