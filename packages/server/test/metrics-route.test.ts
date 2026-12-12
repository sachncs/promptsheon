import type { AppConfig } from '@promptsheon/shared';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/identity/apikey.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { AlertRepo } from '../src/repos/alert.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { InstallMetricsRepo } from '../src/repos/install-metrics.js';
import { collectMetrics, registerMetricsRoutes, type MetricsSources } from '../src/routes/metrics.js';
import { buildTestDb } from './helpers/db.js';

const TOKEN = 'm'.repeat(40);
const ORG_KEY = 'psk_org-key-that-is-valid-elsewhere';
const NOW = Date.parse('2026-12-11T12:00:00.000Z');

let db: Database.Database;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
});

function config(metricsToken?: string): AppConfig {
  return {
    server: { port: 8080, host: '127.0.0.1', dbPath: ':memory:', casPath: '.cas', frontendPath: '', corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false },
    llm: { defaultProvider: 'anthropic', defaultModel: 'm', apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 1, timeoutMs: 1000 },
    auth: { enabled: true, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    ...(metricsToken === undefined ? {} : { metrics: { token: metricsToken } }),
  };
}

/** A database with one tenant whose id and name must never reach the metrics body. */
function seed(): void {
  db = buildTestDb();
  db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-secret-tenant', 'Secret Tenant', 'secret', 'now', 'now')").run();
  db.prepare("INSERT INTO workspaces (id, name, organization, created_at, updated_at, org_id) VALUES ('ws-secret', 's', 's', 'now', 'now', 'org-secret-tenant')").run();
  db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u1', 'org-secret-tenant', 'u1@example.com', 'U', 'admin', 'now', 'now')").run();
  new ApiKeyRepo(db).create({ userId: 'u1', organizationId: 'org-secret-tenant', name: 'org key', keyHash: sha256Hex(ORG_KEY), keyPrefix: 'psk_', role: 'admin' });
  const job = db.prepare("INSERT INTO execution_jobs (id, organization_id, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, available_at, created_at) VALUES (?, 'org-secret-tenant', 'ws-secret', 'hash', 'h', '{}', ?, ?, ?, ?)");
  job.run('j1', 'j1', 'queued', new Date(NOW - 90_000).toISOString(), new Date(NOW - 90_000).toISOString());
  job.run('j2', 'j2', 'queued', new Date(NOW + 600_000).toISOString(), new Date(NOW).toISOString());
  job.run('j3', 'j3', 'failed', new Date(NOW).toISOString(), new Date(NOW).toISOString());
  new AlertRepo(db).createAlert('org-secret-tenant', { ruleId: null, ruleName: 'Secret Tenant spend', severity: 'critical', message: 'Secret Tenant spent too much' });
}

function sources(): MetricsSources {
  return {
    installMetrics: new InstallMetricsRepo(db),
    evidence: () => ({ queued: 3, accepted: 120, dropped: 2, writeFailures: 1, busyRetries: 5 }),
    alertEvaluationFailures: () => 4,
    now: () => NOW,
  };
}

async function serve(metricsToken?: string): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  registerErrorHandler(server);
  server.addHook('onRequest', authMiddleware(config(metricsToken), new ApiKeyRepo(db)));
  registerMetricsRoutes(server, metricsToken, sources());
  server.get('/api/ping', async () => ({ ok: true }));
  await server.ready();
  return server;
}

describe('GET /metrics', () => {
  it('does not exist when no metrics token is configured', async () => {
    seed();
    app = await serve();
    const response = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(response.statusCode).not.toBe(200);
    expect(response.body).not.toContain('promptsheon_');
  });

  it('admits only the metrics token, never an organization API key that works elsewhere', async () => {
    seed();
    app = await serve(TOKEN);

    const asOrg = { authorization: `Bearer ${ORG_KEY}` };
    expect((await app.inject({ method: 'GET', url: '/api/ping', headers: asOrg })).statusCode).toBe(200);

    for (const headers of [{}, asOrg, { authorization: `Bearer ${TOKEN}x` }, { authorization: TOKEN }]) {
      const refused = await app.inject({ method: 'GET', url: '/metrics', headers });
      expect(refused.statusCode).toBe(401);
      expect(refused.body).not.toContain('promptsheon_');
    }
    const allowed = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(allowed.headers['cache-control']).toBe('no-store');
  });

  it('exports install-wide figures and nothing that identifies a tenant', async () => {
    seed();
    const body = collectMetrics(sources());

    expect(body).toContain('promptsheon_evidence_events_total{outcome="accepted"} 120');
    expect(body).toContain('promptsheon_evidence_events_total{outcome="dropped"} 2');
    expect(body).toContain('promptsheon_evidence_events_total{outcome="write_failed"} 1');
    expect(body).toContain('promptsheon_evidence_queue_depth 3');
    expect(body).toContain('promptsheon_evidence_busy_retries_total 5');
    expect(body).toContain('promptsheon_execution_jobs{state="failed"} 1');
    expect(body).toContain('promptsheon_execution_jobs{state="queued"} 2');
    // The job held back until later is not waiting yet.
    expect(body).toContain('promptsheon_execution_oldest_due_job_age_seconds 90');
    expect(body).toContain('promptsheon_alerts_active{severity="critical"} 1');
    expect(body).toContain('promptsheon_alert_rule_evaluation_failures_total 4');
    expect(body).toMatch(/^process_uptime_seconds \d/m);
    for (const identifying of ['org-secret-tenant', 'Secret Tenant', 'ws-secret', 'u1', 'j1']) expect(body).not.toContain(identifying);
  });

  it('is well-formed exposition: every sample belongs to a declared family and ends with a newline', async () => {
    seed();
    const body = collectMetrics(sources());
    const declared = new Set([...body.matchAll(/^# TYPE (\S+) (counter|gauge)$/gm)].map((match) => match[1]));
    const samples = body.split('\n').filter((line) => line !== '' && !line.startsWith('#'));

    expect(body.endsWith('\n')).toBe(true);
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) {
      expect(sample).toMatch(/^[a-z_]+(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?\d+(\.\d+)?(e[+-]?\d+)?$/);
      expect(declared.has(sample.split(/[{ ]/)[0] ?? '')).toBe(true);
    }
  });
});
