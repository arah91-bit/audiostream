import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { isValidCatalogBook } from '../lib/validation.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

/**
 * Registers per-user Saved books endpoints backed by SQLite.
 */
export function registerSavedRoutes(
  app: FastifyInstance,
  store: SavedStore,
  config: AppConfig,
  orchestrator?: GrabOrchestrator
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/saved', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    const rawItems = store.list(userId);
    if (!orchestrator) {
      return { items: rawItems };
    }
    const items = await orchestrator.reconcileSavedItems(
      rawItems,
      (book, job) => store.upsertGrab(userId, book, job),
      userId,
      request.session!.absToken
    );
    return { items };
  });

  app.post<{ Body: { book?: unknown } }>(
    '/api/saved',
    { preHandler: requireAuth },
    async (request, reply) => {
      if (!isValidCatalogBook(request.body?.book)) {
        return reply.code(400).send({ error: 'Valid CatalogBook is required' });
      }
      const userId = request.session!.user.id;
      const item = store.bookmark(userId, request.body.book);
      return { item };
    }
  );

  app.delete<{ Params: { bookId: string } }>(
    '/api/saved/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const bookId = decodeURIComponent(request.params.bookId);
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      const userId = request.session!.user.id;
      const item = store.unbookmark(userId, bookId);
      return { ok: true, item };
    }
  );
}
