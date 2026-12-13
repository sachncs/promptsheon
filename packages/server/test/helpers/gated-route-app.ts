import Fastify, { type FastifyInstance } from 'fastify';
import type { OrgRole } from '@promptsheon/shared';
import { accessMatrixGate, requireClassifiedRoute } from '../../src/middleware/access-gate.js';
import { registerErrorHandler } from '../../src/routes/error-handler.js';
import { testOrgContext } from './org-context.js';

/** Who a request comes from: a member of `orgId` acting with `role`, as authentication would leave them. */
export interface TestCaller {
  orgId: string;
  role: OrgRole;
  userId: string;
}

/**
 * A Fastify app whose route group `register` installs with its real
 * collaborators, behind the production access-matrix gate and error handler,
 * with every request authenticated as `caller()`. Unlike the full route
 * harness (test/security/route-harness.ts), whose collaborators beyond the
 * repositories are stand-ins, this proves what a route does, not only whom it
 * admits. `caller` is read per request so a test can switch identity; no
 * platform operator exists. Caller closes the app.
 */
export async function gatedRouteApp(
  caller: () => TestCaller,
  register: (app: FastifyInstance) => void | Promise<void>,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('onRoute', requireClassifiedRoute);
  registerErrorHandler(app);
  app.addHook('onRequest', async (request) => {
    const { orgId, role, userId } = caller();
    request.userId = userId;
    request.orgContext = testOrgContext(orgId, role, userId);
  });
  app.addHook('preHandler', accessMatrixGate({ platformOperator: () => false }));
  await register(app);
  await app.ready();
  return app;
}
