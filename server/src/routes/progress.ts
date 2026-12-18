import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient, AbsProgressUpdate } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { ReconcilePlaybackProgress } from '../services/playback-progress.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

/**
 * Registers Audiobookshelf progress proxy routes for marking items finished or resetting progress.
 */
export function registerProgressRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig,
  reconcile: ReconcilePlaybackProgress
): void {
  const requireAuth = makeAuthGuard(config);

  async function handleProgressUpdate(
    request: FastifyRequest<{ Params: { itemId: string }; Body: { changedAt?: number } }>,
    reply: FastifyReply,
    update: AbsProgressUpdate,
    isFinished: boolean
  ) {
    try {
      const { changedAt } = request.body ?? {};
      const session = request.session!;
      const libraryItemId = request.params.itemId;
      if (changedAt !== undefined) {
        if (!Number.isSafeInteger(changedAt) || changedAt <= 0) {
          return reply.code(400).send({ error: 'Invalid playback change time' });
        }
        const result = await reconcile(session, libraryItemId, changedAt, update, () =>
          abs.updateProgress(session.absToken, libraryItemId, { ...update, lastUpdate: changedAt })
        );
        return { ok: true, isFinished: result.position.isFinished, ...result };
      }
      await abs.updateProgress(session.absToken, libraryItemId, update);
      return { ok: true, isFinished };
    } catch (err) {
      request.log.error(err, 'Failed to update ABS progress');
      return reply.code(502).send({ error: 'Failed to update progress' });
    }
  }

  app.post<{ Params: { itemId: string }; Body: { changedAt?: number } }>(
    '/api/items/:itemId/progress/finish',
    { preHandler: requireAuth },
    (request, reply) =>
      handleProgressUpdate(request, reply, { isFinished: true }, true)
  );

  app.post<{ Params: { itemId: string }; Body: { changedAt?: number } }>(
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

  app.post<{
    Params: { itemId: string };
    Body: {
      changedAt?: number;
      currentTime?: number;
      duration?: number;
      progress?: number;
      isFinished?: boolean;
    };
  }>(
    '/api/items/:itemId/progress',
    { preHandler: requireAuth },
    (request, reply) => {
      const {
        currentTime,
        duration = 0,
        progress,
        isFinished,
        changedAt,
      } = request.body ?? {};
      if (typeof currentTime !== 'number' || !Number.isFinite(currentTime) || currentTime < 0 ||
          !Number.isFinite(duration) || duration < 0 ||
          (progress !== undefined && (!Number.isFinite(progress) || progress < 0 || progress > 1)) ||
          (isFinished !== undefined && typeof isFinished !== 'boolean')) {
        return reply.code(400).send({ error: 'Invalid playback values' });
      }
      const computedProgress =
        typeof progress === 'number'
          ? progress
          : duration > 0
            ? Math.min(1, Math.max(0, currentTime / duration))
            : 0;
      return handleProgressUpdate(
        request,
        reply,
        {
          currentTime,
          duration,
          progress: computedProgress,
          isFinished: changedAt === undefined ? isFinished ?? false : isFinished,
        },
        isFinished ?? false
      );
    }
  );
}
