#!/usr/bin/env node
/**
 * Standalone promptsheon firewall sidecar.
 *
 * Reads:
 *   PROMPTSHEON_FIREWALL_PORT           (default 9090)
 *   PROMPTSHEON_FIREWALL_UPSTREAM_URL   (required, e.g. https://api.openai.com)
 *   PROMPTSHEON_FIREWALL_DB_PATH        (default ./promptsheon.db)
 *   PROMPTSHEON_FIREWALL_BLOCK_THRESHOLD (warn | block, default block)
 *   PROMPTSHEON_FIREWALL_INTERCEPT_PATH (default /v1/chat/completions)
 *   PROMPTSHEON_FIREWALL_UPSTREAM_HEADERS (JSON object, default {})
 *   PROMPTSHEON_FIREWALL_ACTOR_ID      (default 'firewall-sidecar')
 *   PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS (default 120000, 0 to 3600000, as
 *     for the server): how long migrating the database waits for another
 *     process's write lock
 *
 * The port and the lock wait are validated before the database is opened.
 *
 * Run:
 *   pnpm --filter @promptsheon/server firewall
 */
import Fastify from 'fastify';
import { envInt, migrationLockTimeoutFromEnv } from '../config/env.js';
import { validateEndpointUrl, validatePort } from '../config/validate.js';
import { openMigratedDatabase } from '../db/index.js';
import { AuditChain } from '../audit/chain.js';
import { registerFirewallPlugin } from './middleware.js';
import { redactingLoggerOptions } from '../observability/redaction.js';

/** Port the sidecar listens on unless `PROMPTSHEON_FIREWALL_PORT` says otherwise. */
const DEFAULT_FIREWALL_PORT = 9090;

function envString(key: string, fallback = ''): string {
  return process.env[key] || fallback;
}

function envHeaders(): Record<string, string> {
  const raw = process.env['PROMPTSHEON_FIREWALL_UPSTREAM_HEADERS'];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    }
    return {};
  } catch {
    console.warn(`[firewall] PROMPTSHEON_FIREWALL_UPSTREAM_HEADERS is not valid JSON — ignoring`);
    return {};
  }
}

async function main(): Promise<void> {
  const port = envInt('PROMPTSHEON_FIREWALL_PORT', DEFAULT_FIREWALL_PORT);
  validatePort('PROMPTSHEON_FIREWALL_PORT', port);
  // Read before opening anything, so a bad value stops the sidecar before it touches the database.
  const lockTimeoutMs = migrationLockTimeoutFromEnv();
  const host = envString('PROMPTSHEON_FIREWALL_HOST', '127.0.0.1');
  const upstreamUrl = envString('PROMPTSHEON_FIREWALL_UPSTREAM_URL', '');
  if (!upstreamUrl) {
    console.error('[firewall] PROMPTSHEON_FIREWALL_UPSTREAM_URL is required');
    process.exit(1);
  }
  // The upstream receives the provider credentials the firewall forwards.
  validateEndpointUrl('PROMPTSHEON_FIREWALL_UPSTREAM_URL', upstreamUrl, { production: process.env['NODE_ENV'] === 'production', carriesCredential: true });
  const dbPath = envString('PROMPTSHEON_FIREWALL_DB_PATH', './promptsheon.db');

  const db = await openMigratedDatabase(dbPath, { lockTimeoutMs });

  const chain = new AuditChain(db, false);
  const app = Fastify({ logger: redactingLoggerOptions('info') });
  await registerFirewallPlugin(app, {
    db,
    chain,
    options: {
      upstreamUrl,
      interceptPath: envString('PROMPTSHEON_FIREWALL_INTERCEPT_PATH', '/v1/chat/completions'),
      upstreamHeaders: envHeaders(),
      blockThreshold: envString('PROMPTSHEON_FIREWALL_BLOCK_THRESHOLD', 'block') as 'warn' | 'block',
      actorId: envString('PROMPTSHEON_FIREWALL_ACTOR_ID', 'firewall-sidecar'),
    },
  });

  await app.listen({ port, host });
  console.log(`[firewall] listening on http://${host}:${port}`);
  console.log(`[firewall] upstream=${upstreamUrl}`);
}

main().catch((err) => {
  console.error('[firewall] failed to start', err);
  process.exit(1);
});