import { Writable } from 'node:stream';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { redactingLoggerOptions } from '../src/observability/redaction.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';

const BEARER = 'Bearer abcdefghijklmnopqrst';
const ANTHROPIC_KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const LEAKS = ['abcdefghijklmnopqrst', ANTHROPIC_KEY];

/** A logger built with the production options, writing every line into `lines`. */
function captureLogger(): { logger: pino.Logger; lines: string[] } {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString('utf8'));
      done();
    },
  });
  return { logger: pino(redactingLoggerOptions('info'), sink), lines };
}

function upstreamError(): Error {
  return new Error(`upstream 401: sent ${BEARER} with key ${ANTHROPIC_KEY}`);
}

describe('logged errors pass through redaction', () => {
  it.each([
    ['an Error as the only argument', (logger: pino.Logger) => logger.error(upstreamError())],
    ['an Error with a message', (logger: pino.Logger) => logger.error(upstreamError(), 'request failed')],
    ['an Error under err', (logger: pino.Logger) => logger.error({ err: upstreamError() })],
    ['an Error under another key', (logger: pino.Logger) => logger.warn({ error: upstreamError() }, 'call failed')],
  ])('redacts the message and stack of %s', (_name, log) => {
    const { logger, lines } = captureLogger();
    log(logger);
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? '';
    for (const leak of LEAKS) expect(line).not.toContain(leak);
  });

  it('keeps the redacted message, stack and type of a logged Error', () => {
    const { logger, lines } = captureLogger();
    logger.error(upstreamError());
    const entry: unknown = JSON.parse(lines[0] ?? '{}');
    expect(entry).toMatchObject({
      msg: expect.stringContaining('Bearer [REDACTED]'),
      err: {
        type: 'Error',
        message: expect.stringContaining('[REDACTED]'),
        stack: expect.stringContaining('upstream 401'),
      },
    });
  });
});

describe('the route error handler logs through redaction', () => {
  it('logs an unexpected upstream error with its credentials redacted', async () => {
    const { logger, lines } = captureLogger();
    const loggerInstance: FastifyBaseLogger = logger;
    const app = Fastify({ loggerInstance });
    registerErrorHandler(app);
    app.get('/fail', async () => { throw upstreamError(); });
    try {
      const response = await app.inject({ method: 'GET', url: '/fail' });
      expect(response.statusCode).toBe(500);
    } finally {
      await app.close();
    }
    const logged = lines.join('');
    expect(logged).toContain('upstream 401');
    for (const leak of LEAKS) expect(logged).not.toContain(leak);
  });
});
