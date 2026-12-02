import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  type DeliveryDispositionService,
  reportTaskDelivery,
} from '../../pods/delivery-disposition.js';

export function deliveryDispositionRoutes(
  app: FastifyInstance,
  service: DeliveryDispositionService,
) {
  const params = z.object({ podId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) });
  app.get('/pods/:podId/delivery-disposition', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return service.read(params.parse(request.params).podId, request.user);
  });
  app.post(
    '/pods/:podId/task-delivery-observations',
    { bodyLimit: 4096 },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return service.report(
        params.parse(request.params).podId,
        request.user,
        reportTaskDelivery.parse(request.body),
      );
    },
  );
}
