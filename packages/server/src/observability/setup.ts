import { setupTracer, setupMeter } from '@strands-agents/sdk/telemetry';
import { configureLogging } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import pino from 'pino';
import { redactingLoggerOptions } from './redaction.js';

/** Most log output held in memory while the log destination refuses writes; beyond it, lines are dropped. */
const MAX_PENDING_LOG_BYTES = 16 * 1024 * 1024;

/** Handles produced by {@link setupObservability}. */
export interface ObservabilityHandles {
  /** Redacting structured logger shared by Fastify, the application and Strands. */
  logger: pino.Logger;
  /** Flushes buffered spans and metrics and stops exporting. Resolves at once when export is off. */
  shutdown(): Promise<void>;
}


/**
 * Builds the process's structured logger at `config.server.logLevel`, hands it
 * to Strands, and exports OpenTelemetry traces and metrics to
 * `config.server.otelEndpoint` when one is configured.
 *
 * Call once at boot, before constructing Fastify, and pass the returned logger
 * as Fastify's `loggerInstance` so request logs are redacted too. Each call
 * builds a new logger; nothing is cached.
 *
 * @param destination Where log lines are written; defaults to {@link resilientLogDestination} on stdout.
 */
export function setupObservability(config: AppConfig, destination?: pino.DestinationStream): ObservabilityHandles {
  const telemetry = config.server.otelEndpoint ? startOtlpExport(config.server.otelEndpoint) : [];

  const options: pino.LoggerOptions = { ...redactingLoggerOptions(config.server.logLevel), base: { service: 'promptsheon-server' } };
  const logger = pino(options, destination ?? resilientLogDestination());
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

/**
 * A log destination that can neither end nor hang the process when it
 * refuses writes (a full disk, a closed pipe).
 *
 * pino's default destination writes asynchronously and has no error handler:
 * a failed write becomes an uncaught exception, and on the way out its exit
 * hook retries the unwritten lines forever, so the server neither serves nor
 * exits. This one writes synchronously (no exit hook), handles its errors,
 * keeps refused lines for a later write up to {@link MAX_PENDING_LOG_BYTES},
 * and drops lines beyond that. A pipe that is only momentarily full (EAGAIN)
 * is waited on, as with pino's own synchronous destination, so lines are not
 * lost to a slow log collector.
 *
 * @param fd The file descriptor to write to; stdout by default.
 */
export function resilientLogDestination(fd = 1): pino.DestinationStream {
  const destination = pino.destination({ dest: fd, sync: true, maxLength: MAX_PENDING_LOG_BYTES });
  destination.on('error', () => {
    // The line stays buffered and is retried with the next one; nowhere else is left to report this.
  });
  return destination;
}
