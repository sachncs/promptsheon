import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerErrorHandler, sendFrameworkError } from '../src/routes/error-handler.js';

function errorWithStatus(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

describe('registerErrorHandler', () => {
  let app: FastifyInstance;

  async function respondTo(error: Error): Promise<{ statusCode: number; body: { error: { code: string; message: string } } }> {
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.get('/fail', async () => { throw error; });
    const response = await app.inject({ method: 'GET', url: '/fail' });
    return { statusCode: response.statusCode, body: response.json() };
  }

  afterEach(async () => { await app.close(); });

  it('keeps the message of a client error', async () => {
    const { statusCode, body } = await respondTo(errorWithStatus('manifest is locked', 409));
    expect(statusCode).toBe(409);
    expect(body.error.message).toBe('manifest is locked');
  });

  it('withholds the message of a server error that carries a status', async () => {
    const { statusCode, body } = await respondTo(errorWithStatus('SQLITE_CORRUPT: /var/lib/promptsheon/db.sqlite', 503));
    expect(statusCode).toBe(503);
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).not.toContain('SQLITE');
  });

  it('withholds the message of an unexpected error', async () => {
    const { statusCode, body } = await respondTo(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
    expect(statusCode).toBe(500);
    expect(body.error.message).not.toContain('ECONNREFUSED');
  });

  it.each([0, 100, 200, 302])('treats an error carrying the non-error status %i as an internal error', async (status) => {
    const { statusCode, body } = await respondTo(errorWithStatus('redirect to /internal/admin', status));
    expect(statusCode).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).not.toContain('/internal/admin');
  });
  it('answers a route that does not exist with the error envelope, without echoing the path', async () => {
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    const response = await app.inject({ method: 'GET', url: '/api/does-not-exist?token=<script>' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'route not found' } });
  });

  it('answers a URL that cannot be decoded with the error envelope, without echoing it', async () => {
    app = Fastify({ logger: false, frameworkErrors: sendFrameworkError });
    registerErrorHandler(app);
    app.get('/api/datasets/:id', async () => ({}));
    const response = await app.inject({ method: 'GET', url: '/api/datasets/%00%ff' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'malformed request URL' } });
  });
});
