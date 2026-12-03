import { AutopodError, operatorDisposalRequestSchema } from '@autopod/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PodManager } from '../../pods/pod-manager.js';
import type { PodRepository } from '../../pods/pod-repository.js';

export function operatorDisposalRoutes(
  app: FastifyInstance,
  manager: Pick<PodManager, 'submitOperatorDisposal' | 'observeOperatorDisposal'> &
    Partial<
      Pick<
        PodManager,
        'previewAzureSandboxKill' | 'confirmAzureSandboxKill' | 'observeOperatorExecutionClosure'
      >
    >,
  pods?: PodRepository,
) {
  const params = z.strictObject({ podId: z.string().min(1).max(128) });
  function actor(req: FastifyRequest) {
    if (
      !req.user?.oid?.trim() ||
      !['delegated-user', 'local-dev'].includes(req.user.operatorPrincipal ?? '')
    )
      throw new AutopodError('Authenticated operator required', 'UNAUTHORIZED', 401);
    if (Object.keys(req.query as object).length)
      throw new AutopodError('Query arguments unsupported', 'INVALID_REQUEST', 400);
    return { type: 'human' as const, userId: req.user.oid };
  }
  app.post('/pods/:podId/operator-disposal', async (req, reply) => {
    const human = actor(req);
    reply.header('Cache-Control', 'no-store');
    const id = params.parse(req.params).podId;
    const request = operatorDisposalRequestSchema.parse(req.body);
    if (request.intent === 'azure-sandbox-kill') {
      if (!manager.confirmAzureSandboxKill)
        throw new AutopodError('Azure Kill unavailable', 'AZURE_KILL_UNAVAILABLE', 409);
      return reply.code(202).send(await manager.confirmAzureSandboxKill(id, request, human));
    }
    const r = manager.submitOperatorDisposal(id, request, human);
    return reply.code(202).send(r);
  });
  app.get('/pods/:podId/operator-disposal/azure-kill/preview', async (req, reply) => {
    const human = actor(req);
    reply.header('Cache-Control', 'no-store');
    if (!manager.previewAzureSandboxKill)
      throw new AutopodError('Azure Kill unavailable', 'AZURE_KILL_UNAVAILABLE', 409);
    return manager.previewAzureSandboxKill(params.parse(req.params).podId, human);
  });
  app.get('/pods/:podId/operator-disposal', async (req, reply) => {
    actor(req);
    reply.header('Cache-Control', 'no-store');
    const id = params.parse(req.params).podId;
    pods?.getOrThrow(id);
    return { receipt: pods?.operatorDisposals?.receipt(id) ?? null };
  });
  // Explicit observation may reconcile saved dispatches, but never replays uncertain effects.
  app.get('/pods/:podId/operator-disposal/:key', async (req, reply) => {
    actor(req);
    reply.header('Cache-Control', 'no-store');
    const p = params.extend({ key: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) }).parse(req.params);
    return { receipt: pods?.operatorDisposals?.receipt(p.podId, p.key) ?? null };
  });
  app.post('/pods/:podId/operator-disposal/:key/observe', async (req, reply) => {
    const human = actor(req);
    reply.header('Cache-Control', 'no-store');
    const p = params.extend({ key: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) }).parse(req.params);
    return manager.observeOperatorDisposal(p.podId, p.key, human);
  });
  app.post('/pods/:podId/operator-disposal/:key/observe-execution', async (req, reply) => {
    const human = actor(req);
    reply.header('Cache-Control', 'no-store');
    const p = params.extend({ key: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) }).parse(req.params);
    if (!manager.observeOperatorExecutionClosure)
      throw new AutopodError(
        'Exact execution observation unavailable',
        'DISPOSAL_OBSERVATION_UNAVAILABLE',
        409,
      );
    return manager.observeOperatorExecutionClosure(p.podId, p.key, human);
  });
}
