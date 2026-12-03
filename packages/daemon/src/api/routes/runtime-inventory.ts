import { AutopodError, type RuntimeInventoryReportV1 } from '@autopod/shared';
import type { FastifyInstance } from 'fastify';

export function runtimeInventoryRoutes(
  app: FastifyInstance,
  read: () => Promise<RuntimeInventoryReportV1>,
): void {
  // Uses the server's default operator bearer authentication.
  app.get('/runtime-inventory', { exposeHeadRoute: false }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = request.user;
    if (
      !user?.oid?.trim() ||
      !['delegated-user', 'local-dev'].includes(user.operatorPrincipal ?? '') ||
      !user.roles.some((role) => role === 'admin' || role === 'operator')
    )
      throw new AutopodError('Authenticated operator required', 'FORBIDDEN', 403);
    if (Object.keys(request.query as object).length)
      throw new AutopodError('Query arguments unsupported', 'INVALID_REQUEST', 400);
    return read();
  });
}
