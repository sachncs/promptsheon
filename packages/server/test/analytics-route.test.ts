import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { OrgRole } from '@promptsheon/shared';
import { registerAnalyticsRoutes } from '../src/routes/analytics.js';
import { testOrgContext } from './helpers/org-context.js';

/** Builds the analytics routes behind a member of org-1 with `role` (or none), as `userId`. */
async function analyticsApp(member: { role: OrgRole; userId: string } | null) {
  const repo = {
    perDay: vi.fn().mockReturnValue([]),
    leaderboardByOrg: vi.fn().mockReturnValue([]),
    orgTotals: vi.fn().mockReturnValue({}),
  };
  const app = Fastify({ logger: false });
  if (member) {
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('org-1', member.role, member.userId);
      done();
    });
  }
  registerAnalyticsRoutes(app, { repo, promptCache: { cacheUsage: vi.fn() } } as never);
  await app.ready();
  return { app, repo };
}

describe('user analytics route', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => { await app?.close(); app = undefined; });

  it('requires an organization member', async () => {
    ({ app } = await analyticsApp(null));
    expect((await app.inject({ method: 'GET', url: '/api/analytics/users/user-1?days=7' })).statusCode).toBe(401);
  });

  it('lets a member read their own usage, scoped to their organization', async () => {
    const built = await analyticsApp({ role: 'viewer', userId: 'user-1' });
    app = built.app;
    const response = await app.inject({ method: 'GET', url: '/api/analytics/users/user-1?days=7' });
    expect(response.statusCode).toBe(200);
    expect(built.repo.perDay).toHaveBeenLastCalledWith('user-1', 'org-1', 7);
  });

  it.each<OrgRole>(['viewer', 'editor', 'approver'])("refuses the %s role another member's usage", async (role) => {
    const built = await analyticsApp({ role, userId: 'user-1' });
    app = built.app;
    const response = await app.inject({ method: 'GET', url: '/api/analytics/users/user-2?days=7' });
    expect(response.statusCode).toBe(403);
    expect(built.repo.perDay).not.toHaveBeenCalled();
  });

  it("lets an admin read any member's usage", async () => {
    const built = await analyticsApp({ role: 'admin', userId: 'user-1' });
    app = built.app;
    expect((await app.inject({ method: 'GET', url: '/api/analytics/users/user-2?days=7' })).statusCode).toBe(200);
    expect(built.repo.perDay).toHaveBeenLastCalledWith('user-2', 'org-1', 7);
  });

  it.each<OrgRole>(['viewer', 'editor', 'approver'])('refuses the %s role the leaderboard and organization totals', async (role) => {
    const built = await analyticsApp({ role, userId: 'user-1' });
    app = built.app;
    expect((await app.inject({ method: 'GET', url: '/api/analytics/leaderboard' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/analytics/org-totals' })).statusCode).toBe(403);
    expect(built.repo.leaderboardByOrg).not.toHaveBeenCalled();
    expect(built.repo.orgTotals).not.toHaveBeenCalled();
  });

  it('serves the leaderboard and organization totals to an admin', async () => {
    const built = await analyticsApp({ role: 'admin', userId: 'user-1' });
    app = built.app;
    expect((await app.inject({ method: 'GET', url: '/api/analytics/leaderboard?days=7&limit=5' })).statusCode).toBe(200);
    expect(built.repo.leaderboardByOrg).toHaveBeenLastCalledWith('org-1', { days: 7, limit: 5 });
    expect((await app.inject({ method: 'GET', url: '/api/analytics/org-totals?days=7' })).statusCode).toBe(200);
    expect(built.repo.orgTotals).toHaveBeenLastCalledWith('org-1', 7);
  });
});
