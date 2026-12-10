import { setupTracer, setupMeter } from '@strands-agents/sdk/telemetry';
import { configureLogging } from '@strands-agents/sdk';
import type { AppConfig } from '@promptsheon/shared';
import pino from 'pino';

/** Handles produced by {@link setupObservability}. */
export interface ObservabilityHandles {
  /** Redacting structured logger shared by Fastify, the application and Strands. */
  logger: pino.Logger;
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
 * to Strands, and enables OpenTelemetry export when an endpoint is configured.
 *
 * Call once at boot, before constructing Fastify, and pass the returned logger
 * as Fastify's `loggerInstance` so request logs are redacted too. Each call
 * builds a new logger; nothing is cached.
 *
 * @param destination Where log lines are written; defaults to stdout.
 */
export function setupObservability(config: AppConfig, destination?: pino.DestinationStream): ObservabilityHandles {
  if (config.server.otelEndpoint) {
    try {
      setupTracer({ exporters: { otlp: true } });
    } catch (e) {
      console.error('[observability] setupTracer failed:', (e as Error).message);
    }
    try {
      setupMeter({ exporters: { otlp: true } });
    } catch (e) {
      console.error('[observability] setupMeter failed:', (e as Error).message);
    }
  }

  const options: pino.LoggerOptions = {
    level: config.server.logLevel,
    base: { service: 'promptsheon-server' },
    redact: { paths: REDACTED_LOG_PATHS, censor: '[REDACTED]' },
  };
  const logger = destination ? pino(options, destination) : pino(options);
  configureLogging(logger);
  return { logger };
}
