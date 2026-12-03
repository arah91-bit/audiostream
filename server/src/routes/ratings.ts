import type { FastifyInstance } from 'fastify';
import { isValidStarRating } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { RatingsStore } from '../db/ratings-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

/**
 * Registers per-user personal 1-5 star rating endpoints backed by SQLite.
 */
export function registerRatingsRoutes(
  app: FastifyInstance,
  store: RatingsStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/ratings', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    return { ratings: store.list(userId) };
  });

  app.put<{ Params: { bookId: string }; Body: { rating?: unknown } }>(
    '/api/ratings/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const bookId = decodeURIComponent(request.params.bookId).trim();
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      if (!isValidStarRating(request.body?.rating)) {
        return reply.code(400).send({ error: 'rating must be an integer between 1 and 5' });
      }
      const userId = request.session!.user.id;
      const rating = store.set(userId, bookId, request.body.rating);
      return { rating };
    }
  );

  app.delete<{ Params: { bookId: string } }>(
    '/api/ratings/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const bookId = decodeURIComponent(request.params.bookId).trim();
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      const userId = request.session!.user.id;
      store.remove(userId, bookId);
      return { ok: true };
    }
  );
}
