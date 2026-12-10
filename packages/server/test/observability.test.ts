import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { setupObservability } from '../src/observability/setup.js';
import { buildTestConfig } from './helpers/config.js';

/** Collects every JSON line the logger writes. */
function captureLines(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  const lines = () => chunks.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { stream, lines };
}

function configWithLogLevel(logLevel: string) {
  const config = buildTestConfig();
  return { ...config, server: { ...config.server, logLevel } };
}

describe('setupObservability', () => {
  it('logs at the configured level', () => {
    const { stream, lines } = captureLines();
    const { logger } = setupObservability(configWithLogLevel('warn'), stream);

    logger.info('dropped');
    logger.warn('kept');

    expect(lines().map((line) => line['msg'])).toEqual(['kept']);
  });

  it('redacts credentials in request headers and nested error configs', () => {
    const { stream, lines } = captureLines();
    const { logger } = setupObservability(configWithLogLevel('info'), stream);

    logger.info({
      req: { headers: { authorization: 'Bearer live-key', 'x-api-key': 'raw-key', cookie: 'sid=1' } },
      err: { config: { headers: { authorization: 'Bearer provider-key' } } },
      body: { apiKey: 'sk-body' },
    }, 'provider failed');

    const output = JSON.stringify(lines());
    expect(output).not.toContain('live-key');
    expect(output).not.toContain('raw-key');
    expect(output).not.toContain('sid=1');
    expect(output).not.toContain('provider-key');
    expect(output).not.toContain('sk-body');
  });

  it('returns a fresh logger on every call instead of a cached one', () => {
    const first = setupObservability(configWithLogLevel('info'), captureLines().stream);
    const second = setupObservability(configWithLogLevel('info'), captureLines().stream);
    expect(second.logger).not.toBe(first.logger);
  });

  it('serves as the Fastify request logger so route logs are redacted', async () => {
    const { stream, lines } = captureLines();
    const { logger } = setupObservability(configWithLogLevel('info'), stream);
    const app = Fastify({ loggerInstance: logger });
    app.get('/leak', async (request) => {
      request.log.error({ req: { headers: request.headers } }, 'route failure');
      return { ok: true };
    });

    await app.inject({ method: 'GET', url: '/leak', headers: { authorization: 'Bearer route-key' } });
    await app.close();

    const output = JSON.stringify(lines());
    expect(output).toContain('route failure');
    expect(output).not.toContain('route-key');
  });
});
