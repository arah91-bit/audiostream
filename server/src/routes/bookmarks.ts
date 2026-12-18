import type { FastifyInstance } from 'fastify';
import { AbsHttpError, type AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

/**
 * Registers BFF proxy routes for Audiobookshelf audio bookmarks
 * scoped to the authenticated user's ABS token and LibraryItem.
 */
export function registerBookmarkRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get<{ Params: { itemId: string } }>(
    '/api/items/:itemId/bookmarks',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const bookmarks = await abs.listBookmarks(
          request.session!.absToken,
          request.params.itemId
        );
        return { bookmarks };
      } catch (err) {
        request.log.error(err, 'Failed to list ABS bookmarks');
        return reply.code(502).send({ error: 'Failed to load bookmarks' });
      }
    }
  );

  app.post<{
    Params: { itemId: string };
    Body: { title?: string; time?: number };
  }>(
    '/api/items/:itemId/bookmarks',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { title, time } = request.body ?? {};
      if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) {
        return reply.code(400).send({ error: 'Invalid bookmark timestamp' });
      }
      const cleanTitle =
        typeof title === 'string' && title.trim().length > 0
          ? title.trim()
          : 'Bookmark';

      try {
        const bookmark = await abs.createBookmark(
          request.session!.absToken,
          request.params.itemId,
          cleanTitle,
          time
        );
        return reply.code(201).send({ bookmark });
      } catch (err) {
        request.log.error(err, 'Failed to create ABS bookmark');
        return reply.code(502).send({ error: 'Failed to create bookmark' });
      }
    }
  );

  app.patch<{ Params: { itemId: string; time: string }; Body: { title?: string } }>(
    '/api/items/:itemId/bookmarks/:time',
    { preHandler: requireAuth },
    async (request, reply) => {
      const time = Number(request.params.time);
      if (!request.params.time.trim() || !Number.isFinite(time) || time < 0) {
        return reply.code(400).send({ error: 'Invalid bookmark timestamp' });
      }
      const title = request.body?.title;
      if (typeof title !== 'string' || !title.trim()) {
        return reply.code(400).send({ error: 'A bookmark title is required' });
      }

      try {
        const bookmark = await abs.renameBookmark(
          request.session!.absToken, request.params.itemId, time, title.trim()
        );
        return { bookmark };
      } catch (err) {
        if (err instanceof AbsHttpError && err.status === 404) {
          return reply.code(404).send({ error: 'Bookmark no longer exists' });
        }
        request.log.error(err, 'Failed to rename ABS bookmark');
        return reply.code(502).send({ error: 'Failed to rename bookmark' });
      }
    }
  );

  app.delete<{ Params: { itemId: string; time: string } }>(
    '/api/items/:itemId/bookmarks/:time',
    { preHandler: requireAuth },
    async (request, reply) => {
      const time = Number(request.params.time);
      if (!Number.isFinite(time) || time < 0) {
        return reply.code(400).send({ error: 'Invalid bookmark timestamp' });
      }

      try {
        await abs.deleteBookmark(
          request.session!.absToken,
          request.params.itemId,
          time
        );
        return { ok: true };
      } catch (err) {
        request.log.error(err, 'Failed to delete ABS bookmark');
        return reply.code(502).send({ error: 'Failed to delete bookmark' });
      }
    }
  );
}
