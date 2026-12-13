import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerAlertRoutes } from '../src/routes/alert.js';
import { AlertRepo } from '../src/repos/alert.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';
import { buildDbAtVersion, migrateToLatest, seedTenant } from './tenancy-fixtures.js';

const RULE = { name: 'latency', type: 'latency', severity: 'warning', threshold: 500 };

describe('alert rules and alerts across organizations', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let repo: AlertRepo;
  let caller: OrgContext | undefined;
  const asA = testOrgContext('org-a', 'admin', 'user-a');
  const asB = testOrgContext('org-b', 'admin', 'user-b');

  beforeEach(async () => {
    db = buildTestDb();
    seedTenant(db, 'a');
    seedTenant(db, 'b');
    repo = new AlertRepo(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerAlertRoutes(app, repo);
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
  });

  async function createRuleAs(context: OrgContext): Promise<string> {
    caller = context;
    const response = await app.inject({ method: 'POST', url: '/api/alert-rules', payload: RULE });
    expect(response.statusCode).toBe(201);
    return (response.json() as { id: string }).id;
  }

  it('refuses a rule of a type nothing evaluates, on create and on update', async () => {
    const id = await createRuleAs(asA);
    const created = await app.inject({ method: 'POST', url: '/api/alert-rules', payload: { ...RULE, type: 'queue-depth' } });
    expect(created.statusCode).toBe(422);
    const changed = await app.inject({ method: 'PUT', url: `/api/alert-rules/${id}`, payload: { type: 'queue-depth' } });
    expect(changed.statusCode).toBe(422);
    expect(repo.findRuleByIdInOrg(id, 'org-a')?.type).toBe('latency');
  });

  it('keeps every field a partial update leaves out', async () => {
    const id = await createRuleAs(asA);
    const tuned = { enabled: false, threshold: 750, duration: 120, window: 300 };
    expect((await app.inject({ method: 'PUT', url: `/api/alert-rules/${id}`, payload: tuned })).statusCode).toBe(200);
    const renamed = await app.inject({ method: 'PUT', url: `/api/alert-rules/${id}`, payload: { name: 'p95 latency' } });
    expect(renamed.statusCode).toBe(200);
    expect(repo.findRuleByIdInOrg(id, 'org-a')).toMatchObject({ name: 'p95 latency', ...tuned });
  });

  it('lists only the caller organization\'s rules', async () => {
    await createRuleAs(asA);
    caller = asB;
    expect((await app.inject({ method: 'GET', url: '/api/alert-rules' })).json()).toEqual([]);
    caller = asA;
    expect((await app.inject({ method: 'GET', url: '/api/alert-rules' })).json()).toHaveLength(1);
  });

  it('does not let another organization read, change or delete a rule', async () => {
    const id = await createRuleAs(asA);
    caller = asB;
    expect((await app.inject({ method: 'GET', url: `/api/alert-rules/${id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/alert-rules/${id}`, payload: { name: 'hijacked' } })).statusCode).toBe(404);
    await app.inject({ method: 'DELETE', url: `/api/alert-rules/${id}` });
    caller = asA;
    const rule = (await app.inject({ method: 'GET', url: `/api/alert-rules/${id}` })).json() as { name: string };
    expect(rule.name).toBe('latency');
  });

  it('does not list or acknowledge another organization\'s alerts', async () => {
    const alert = repo.createAlert('org-a', { ruleId: null, ruleName: 'latency', severity: 'warning', message: 'slow' });
    caller = asB;
    expect((await app.inject({ method: 'GET', url: '/api/alerts' })).json()).toEqual([]);
    expect((await app.inject({ method: 'PUT', url: `/api/alerts/${alert.id}/acknowledge` })).statusCode).toBe(404);
    caller = asA;
    const alerts = (await app.inject({ method: 'GET', url: '/api/alerts' })).json() as Array<{ id: string; acknowledgedAt: string | null }>;
    expect(alerts.map((a) => [a.id, a.acknowledgedAt])).toEqual([[alert.id, null]]);
  });

  it('records the acknowledging user', async () => {
    const alert = repo.createAlert('org-a', { ruleId: null, ruleName: 'latency', severity: 'warning', message: 'slow' });
    caller = asA;
    const acknowledged = (await app.inject({ method: 'PUT', url: `/api/alerts/${alert.id}/acknowledge` })).json() as { acknowledgedBy: string };
    expect(acknowledged.acknowledgedBy).toBe('user-a');
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/alert-rules' })).statusCode).toBe(401);
  });
});

describe('migration 078 backfill', () => {
  function insertLegacyRule(db: Database.Database, id: string): void {
    db.prepare("INSERT INTO alert_rules (id, name, type, severity) VALUES (?, 'r', 'latency', 'info')").run(id);
    db.prepare("INSERT INTO alerts (id, rule_id, rule_name, severity, message) VALUES (?, ?, 'r', 'info', 'm')").run(`alert-${id}`, id);
  }

  it('assigns legacy rows to the only organization of a single-tenant install', () => {
    const db = buildDbAtVersion(77);
    seedTenant(db, 'a');
    insertLegacyRule(db, 'legacy');
    migrateToLatest(db);
    const repo = new AlertRepo(db);
    expect(repo.findRulesInOrg('org-a').map((r) => r.id)).toEqual(['legacy']);
    expect(repo.findAlertsInOrg('org-a').map((a) => a.id)).toEqual(['alert-legacy']);
    db.close();
  });

  it('leaves legacy rows owned by no organization when several exist', () => {
    const db = buildDbAtVersion(77);
    seedTenant(db, 'a');
    seedTenant(db, 'b');
    insertLegacyRule(db, 'legacy');
    migrateToLatest(db);
    const repo = new AlertRepo(db);
    expect(repo.findRulesInOrg('org-a')).toEqual([]);
    expect(repo.findRulesInOrg('org-b')).toEqual([]);
    expect(repo.findAlertsInOrg('org-a')).toEqual([]);
    db.close();
  });
});
