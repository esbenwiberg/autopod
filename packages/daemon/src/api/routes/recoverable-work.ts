import { AutopodError, type JwtPayload } from '@autopod/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RecoverableWork } from '../../pods/recoverable-work.js';

const path = '/pods/:podId/recoverable-work';
const pod = z.object({ podId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) });
const id = z.string().uuid();
const prepare = z
  .object({
    requestId: id,
    candidateId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.enum(['copy', 'brief']),
  })
  .strict();

/** Absence of policy does not even permit reading candidate metadata. No pod-token mode. */
export function recoverableWorkRoutes(app: FastifyInstance, service?: RecoverableWork) {
  const enabled = (actor?: JwtPayload | null) => {
    if (actor?.operatorPrincipal !== 'delegated-user')
      throw new AutopodError(
        'An authenticated human operator is required.',
        'RECOVERY_EXPORT_DENIED',
        403,
      );
    if (!service)
      throw new AutopodError(
        'Independent export is disabled: this daemon has no qualified repository access and export policy. No source was read.',
        'RECOVERY_POLICY_UNAVAILABLE',
        503,
      );
    return { actor, service };
  };
  app.get(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { actor, service } = enabled(request.user);
    return service.discover(pod.parse(request.params).podId, actor);
  });
  app.post(`${path}/prepare`, { bodyLimit: 4096 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { actor, service } = enabled(request.user);
    return service.prepare(pod.parse(request.params).podId, actor, prepare.parse(request.body));
  });
  app.get(`${path}/exports/:id`, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    const { actor, service } = enabled(request.user);
    const params = pod.extend({ id }).parse(request.params);
    return service.export(params.podId, actor, params.id);
  });
}
