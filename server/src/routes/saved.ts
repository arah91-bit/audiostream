import { visibleBook } from '../standalone/access.js';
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
    if (orchestrator && !request.visibleItems) {
      await orchestrator.reconcileSavedItems(
        store.list(userId),
        (book, job) => store.updateGrab(userId, book, job),
        request.session!.absToken
      );
    }
    return { items: store.list(userId).filter(row => visibleBook(request, row)) };
  });

  app.post<{ Body: { book?: unknown; queueOnRelease?: { asin?: string; releaseAt?: number } } }>(
    '/api/saved',
    { preHandler: requireAuth },
    async (request, reply) => {
      if (!isValidCatalogBook(request.body?.book)) {
        return reply.code(400).send({ error: 'Valid CatalogBook is required' });
      }
      const userId = request.session!.user.id;
      const book = request.body.book;
      if (!visibleBook(request, { book })) return reply.code(404).send({ error: 'Unavailable' });
      const pending = request.body.queueOnRelease;
      let schedule;
      if (pending !== undefined) {
        const edition = [...book.editions, book.defaultEdition].find(e => e?.primaryAsin === pending?.asin);
        const releaseAt = pending?.releaseAt;
        const catalogDate = Date.parse(edition?.releaseDate ?? '');
        // Midnight on the listener's release day can differ from UTC by up to 14 hours.
        if (!edition || typeof releaseAt !== 'number' || !Number.isSafeInteger(releaseAt) ||
            !Number.isFinite(catalogDate) || Math.abs(catalogDate - releaseAt) > 14 * 3600_000) {
          return reply.code(400).send({ error: 'Invalid scheduled release date' });
        }
        schedule = { edition, releaseAt };
      }
      const item = store.bookmark(userId, book, Date.now(), schedule);
      return { item: visibleBook(request, item) ? item : null };
    }
  );

  app.delete<{ Params: { bookId: string } }>(
    '/api/saved/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { bookId } = request.params;
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      const userId = request.session!.user.id;
      const item = store.unbookmark(userId, bookId);
      return { ok: true, item: item && visibleBook(request, item) ? item : null };
    }
  );

  app.delete<{ Params: { bookId: string; jobId: string } }>(
    '/api/saved/:bookId/imports/:jobId',
    { preHandler: requireAuth },
    async (request) => {
      const { bookId, jobId } = request.params;
      store.dismissGrab(request.session!.user.id, bookId, jobId);
      return { ok: true };
    }
  );
}
