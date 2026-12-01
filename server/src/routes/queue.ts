import type { FastifyInstance } from 'fastify';
import type {
  CatalogBook,
  Edition,
  PlayQueueItem,
  PlayQueueSource,
} from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { QueueStore } from '../db/queue-store.js';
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

function isValidEdition(value: unknown): value is Edition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const e = value as Record<string, unknown>;
  return typeof e.primaryAsin === 'string' && Array.isArray(e.asins);
}

/**
 * Registers per-user Play Queue CRUD & reorder endpoints backed by SQLite.
 */
export function registerQueueRoutes(
  app: FastifyInstance,
  store: QueueStore,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/queue', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    return store.getState(userId);
  });

  app.post<{
    Body: { book?: unknown; edition?: unknown; source?: unknown };
  }>('/api/queue', { preHandler: requireAuth }, async (request, reply) => {
    if (!isValidCatalogBook(request.body?.book)) {
      return reply.code(400).send({ error: 'Valid CatalogBook is required' });
    }
    const book = request.body.book;
    const edition = isValidEdition(request.body.edition)
      ? request.body.edition
      : book.defaultEdition;
    const source: PlayQueueSource =
      request.body.source === 'series' ? 'series' : 'manual';

    const userId = request.session!.user.id;
    return store.append(userId, book, edition, source);
  });

  app.put<{
    Body: { items?: unknown; overridden?: unknown };
  }>('/api/queue', { preHandler: requireAuth }, async (request, reply) => {
    if (!Array.isArray(request.body?.items)) {
      return reply.code(400).send({ error: 'items array is required' });
    }

    const parsedItems: PlayQueueItem[] = [];
    for (const raw of request.body.items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return reply.code(400).send({ error: 'Invalid queue item' });
      }
      const entry = raw as Record<string, unknown>;
      if (!isValidCatalogBook(entry.book)) {
        return reply.code(400).send({ error: 'Invalid CatalogBook in queue' });
      }
      const edition = isValidEdition(entry.edition)
        ? entry.edition
        : entry.book.defaultEdition;
      parsedItems.push({
        book: entry.book,
        edition,
        addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : Date.now(),
        source: entry.source === 'series' ? 'series' : 'manual',
      });
    }

    const overridden =
      typeof request.body.overridden === 'boolean'
        ? request.body.overridden
        : true;
    const userId = request.session!.user.id;
    return store.replace(userId, parsedItems, overridden);
  });

  app.delete<{
    Params: { bookId: string };
    Querystring: { advance?: string };
  }>(
    '/api/queue/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const bookId = decodeURIComponent(request.params.bookId);
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      const userId = request.session!.user.id;
      const markOverridden = request.query?.advance !== 'true';
      const state = store.remove(userId, bookId, markOverridden);
      return { ok: true, ...state };
    }
  );

  app.delete('/api/queue', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    const state = store.clear(userId, true);
    return { ok: true, ...state };
  });
}
