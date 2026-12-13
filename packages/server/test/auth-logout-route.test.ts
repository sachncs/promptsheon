import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerAuthSessionRoutes } from '../src/routes/auth-session.js';
import { buildRouteHarness, type RouteHarness } from './security/route-harness.js';

/**
 * DELETE /api/auth/logout ends the browser session: it answers anyone (the
 * access matrix lists it as public, so an expired session can still sign
 * out) and replaces the HttpOnly session cookie with an expired, empty one,
 * after which the browser no longer authenticates.
 */

const SESSION_COOKIE = 'promptsheon_session';

let harness: RouteHarness;

beforeAll(async () => {
  harness = await buildRouteHarness();
}, 60_000);

afterAll(async () => {
  await harness.close();
});

/** The `name=value` pair a Set-Cookie header stores, as a browser would send it back. */
function cookiePair(setCookie: string | string[] | number | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (typeof header !== 'string') throw new Error('response set no cookie');
  return header.split(';')[0] ?? '';
}

describe('DELETE /api/auth/logout', () => {
  it('expires the session cookie and reports the caller signed out, with no credential needed', async () => {
    const response = await harness.app.inject({ method: 'DELETE', url: '/api/auth/logout' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ authenticated: false });
    expect(response.headers['set-cookie']).toBe(`${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  });

  it('ends a browser session: the session cookie authenticates before logout, the cookie logout sets does not', async () => {
    const token = harness.token(harness.a, 'viewer');
    const session = await harness.app.inject({ method: 'POST', url: '/api/auth/session', headers: { authorization: `Bearer ${token}` } });
    expect(session.statusCode).toBe(200);
    const signedIn = cookiePair(session.headers['set-cookie']);
    expect((await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: signedIn } })).json())
      .toMatchObject({ id: harness.userId(harness.a, 'viewer') });

    const logout = await harness.app.inject({ method: 'DELETE', url: '/api/auth/logout', headers: { cookie: signedIn } });
    expect(logout.statusCode).toBe(200);
    const signedOut = cookiePair(logout.headers['set-cookie']);
    expect(signedOut).toBe(`${SESSION_COOKIE}=`);

    const after = await harness.app.inject({ method: 'GET', url: '/api/users/me', headers: { cookie: signedOut } });
    expect(after.statusCode).toBe(401);
    expect(after.json()).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
  });

  it('marks the expired cookie Secure in production, so it replaces the Secure session cookie', async () => {
    const app = Fastify({ logger: false });
    registerAuthSessionRoutes(app, 'production');
    await app.ready();
    try {
      const response = await app.inject({ method: 'DELETE', url: '/api/auth/logout' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['set-cookie']).toBe(`${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`);
    } finally {
      await app.close();
    }
  });
});
