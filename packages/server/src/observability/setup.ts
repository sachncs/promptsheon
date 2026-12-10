import { setupTracer, setupMeter } from '@strands-agents/sdk/telemetry';
import { configureLogging } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import pino from 'pino';

/** Handles produced by {@link setupObservability}. */
export interface ObservabilityHandles {
  /** Redacting structured logger shared by Fastify, the application and Strands. */
  logger: pino.Logger;
  /** Flushes buffered spans and metrics and stops exporting. Resolves at once when export is off. */
  shutdown(): Promise<void>;
}

/**
 * Credential-bearing fields removed from every log line. Request headers,
 * provider error configs (`err.config.headers`) and request bodies are the
 * places a caller's or provider's key ends up when a call fails.
 */
const REDACTED_LOG_PATHS = [
  '*.apiKey', '*.api_key', '*.authorization', '*.cookie', '*.password', '*.secret', '*.token',
  '*.*.apiKey', '*.*.authorization',
  '*.headers.authorization', '*.headers.cookie', '*.headers["x-api-key"]',
  '*.*.headers.authorization', '*.*.headers.cookie', '*.*.headers["x-api-key"]',
];

/**
 * Builds the process's structured logger at `config.server.logLevel`, hands it
 * to Strands, and exports OpenTelemetry traces and metrics to
 * `config.server.otelEndpoint` when one is configured.
 *
 * Call once at boot, before constructing Fastify, and pass the returned logger
 * as Fastify's `loggerInstance` so request logs are redacted too. Each call
 * builds a new logger; nothing is cached.
 *
 * @param destination Where log lines are written; defaults to stdout.
 */
export function setupObservability(config: AppConfig, destination?: pino.DestinationStream): ObservabilityHandles {
  const telemetry = config.server.otelEndpoint ? startOtlpExport(config.server.otelEndpoint) : [];

  const options: pino.LoggerOptions = {
    level: config.server.logLevel,
    base: { service: 'promptsheon-server' },
    redact: { paths: REDACTED_LOG_PATHS, censor: '[REDACTED]' },
  };
  const logger = destination ? pino(options, destination) : pino(options);
  configureLogging(logger);
  return {
    logger,
    shutdown: async () => { await Promise.all(telemetry.map((provider) => provider.shutdown())); },
  };
}

/**
 * Registers Strands' trace and meter providers with OTLP exporters bound to
 * `endpoint`. The exporters Strands builds take no options and read
 * `OTEL_EXPORTER_OTLP_ENDPOINT` when constructed, so the configured endpoint
 * is written there first; it overrides any value inherited from the
 * environment so telemetry goes where the operator configured it.
 */
function startOtlpExport(endpoint: string): Array<{ shutdown(): Promise<void> }> {
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = endpoint;
  return [setupTracer({ exporters: { otlp: true } }), setupMeter({ exporters: { otlp: true } })];
}
