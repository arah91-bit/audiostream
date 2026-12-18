import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ItemProgressUpdate } from '@audiostream/shared';
import { AbsHttpError, type AbsClient, type AbsProgressUpdate } from '../clients/abs.js';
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

  app.post<{ Body: { items: ItemProgressUpdate[] } }>(
    '/api/progress/batch',
    {
      preHandler: requireAuth,
      schema: {
        body: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 2,
              maxItems: 50,
              items: {
                type: 'object',
                required: ['libraryItemId', 'currentTime', 'duration', 'isFinished'],
                properties: {
                  libraryItemId: { type: 'string', minLength: 1 },
                  currentTime: { type: 'number', minimum: 0 },
                  duration: { type: 'number', minimum: 0 },
                  isFinished: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { absToken } = request.session!;
      const items = request.body.items.map(({ libraryItemId, currentTime, duration, isFinished }) => ({
        libraryItemId,
        currentTime,
        duration,
        isFinished,
        progress: duration > 0 ? Math.min(1, currentTime / duration) : 0,
      }));
      try {
        await abs.updateProgressBatch(absToken, items);
      } catch (err) {
        if (err instanceof AbsHttpError && [404, 405, 501].includes(err.status)) {
          return reply.code(501).send({ error: 'Audiobookshelf batch updates are unavailable' });
        }
        request.log.error(err, 'Failed to batch update ABS progress');
        return reply.code(502).send({ error: 'Failed to update progress' });
      }

      // Audiobookshelf can return 200 after skipping individual items.
      const confirmed = await Promise.allSettled(items.map(async (item) => {
        const progress = await abs.getItemProgress(absToken, item.libraryItemId);
        return progress?.isFinished === item.isFinished &&
          (item.isFinished || Math.abs(progress.currentTime - item.currentTime) < 0.01);
      }));
      return {
        updatedItemIds: items.filter((_, index) => {
          const result = confirmed[index];
          return result.status === 'fulfilled' && result.value;
        }).map((item) => item.libraryItemId),
      };
    }
  );

  app.get<{ Params: { itemId: string } }>(
    '/api/items/:itemId/progress',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const progress = await abs.getItemProgress(request.session!.absToken, request.params.itemId);
        return { progress };
      } catch (err) {
        request.log.error(err, 'Failed to read ABS progress');
        return reply.code(502).send({ error: 'Failed to read progress' });
      }
    }
  );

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

  app.post<{ Params: { itemId: string } }>(
    '/api/items/:itemId/progress/remove-from-continue-listening',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        await abs.removeFromContinueListening(
          request.session!.absToken,
          request.params.itemId
        );
        return { ok: true };
      } catch (err) {
        request.log.error(err, 'Failed to remove item from Continue Listening');
        return reply
          .code(502)
          .send({ error: 'Failed to remove from Continue Listening' });
      }
    }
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
