import type { FastifyInstance } from 'fastify';
import type { CatalogBook } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

function isValidCatalogBook(value: unknown): value is CatalogBook {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const b = value as Record<string, unknown>;
  return (
    typeof b.id === 'string' &&
    b.id.trim().length > 0 &&
    typeof b.title === 'string' &&
    b.title.trim().length > 0 &&
    Array.isArray(b.authors) &&
    Array.isArray(b.editions) &&
    typeof b.defaultEdition === 'object' &&
    b.defaultEdition !== null
  );
}

/**
 * Registers per-user Saved books endpoints backed by SQLite.
 */
export function registerSavedRoutes(
  app: FastifyInstance,
  store: SavedStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/saved', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    return { items: store.list(userId) };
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
