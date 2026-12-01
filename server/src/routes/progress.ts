import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient, AbsProgressUpdate } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

/**
 * Registers Audiobookshelf progress proxy routes for marking items finished or resetting progress.
 */
export function registerProgressRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  async function handleProgressUpdate(
    request: FastifyRequest<{ Params: { itemId: string } }>,
    reply: FastifyReply,
    update: AbsProgressUpdate,
    isFinished: boolean
  ) {
    try {
      await abs.updateProgress(
        request.session!.absToken,
        request.params.itemId,
        update
      );
      return { ok: true, isFinished };
    } catch (err) {
      request.log.error(err, 'Failed to update ABS progress');
      return reply.code(502).send({ error: 'Failed to update progress' });
    }
  }

  app.post<{ Params: { itemId: string } }>(
    '/api/items/:itemId/progress/finish',
    { preHandler: requireAuth },
    (request, reply) =>
      handleProgressUpdate(request, reply, { isFinished: true }, true)
  );

  app.post<{ Params: { itemId: string } }>(
    '/api/items/:itemId/progress/reset',
    { preHandler: requireAuth },
    (request, reply) =>
      handleProgressUpdate(
        request,
        reply,
        { isFinished: false, currentTime: 0, progress: 0 },
        false
      )
  );
}
