import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { getTracer } from '@strands-agents/sdk/telemetry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupObservability } from '../src/observability/setup.js';
import { buildTestConfig } from './helpers/config.js';

const discard = new Writable({ write(_chunk, _encoding, callback) { callback(); } });

describe('OpenTelemetry export', () => {
  let collector: Server;
  let collectorUrl: string;
  const receivedPaths: string[] = [];
  const previousEndpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  beforeAll(async () => {
    collector = createServer((request, response) => {
      receivedPaths.push(request.url ?? '');
      request.resume();
      request.on('end', () => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
    // A stale value from the environment must not win over the configured endpoint.
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'http://127.0.0.1:9';
  });

  afterAll(async () => {
    if (previousEndpoint === undefined) delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    else process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = previousEndpoint;
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  });

  it('sends spans to PROMPTSHEON_OTEL_ENDPOINT', async () => {
    const config = buildTestConfig();
    const observability = setupObservability({ ...config, server: { ...config.server, otelEndpoint: collectorUrl } }, discard);

    getTracer().startSpan('wiring.otel.probe').end();
    await observability.shutdown();

    expect(receivedPaths).toContain('/v1/traces');
  });
});
