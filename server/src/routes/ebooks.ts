import type { LocalMedia } from '../standalone/media.js';
import type { FastifyInstance } from 'fastify';
import { getEditionLibraryItemId, type CatalogBook } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { isValidCatalogBook } from '../lib/validation.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { EbookImports } from '../services/ebook-imports.js';
import { visibleBook } from '../standalone/access.js';

export function registerEbookRoutes(app: FastifyInstance, config: AppConfig, imports: EbookImports, saved: SavedStore, media?: LocalMedia) {
  const preHandler = makeAuthGuard(config);

  app.get('/api/ebooks', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    reply.header('Cache-Control', 'private, no-store');
    if (!request.visibleItems) {
      for (const entry of saved.list(user.id)) {
        const audio = entry.unstartedGrab;
        if (audio?.status === 'ready' && audio.libraryItemId) {
          imports.attached(user.id, absToken, entry.book.id, audio.asins[0], audio.libraryItemId);
        }
      }
    }
    const items = imports.list(user.id, absToken, request.visibleItems,
      (id, revision) => media?.alignment(id, revision)?.audioRevision,
    ).filter(row => visibleBook(request, row));
    return { items };
  });

  app.post<{ Body: { book?: CatalogBook; asin?: string } }>('/api/ebooks', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    const { book, asin } = request.body ?? {};
    if (!isValidCatalogBook(book) || book.id.length > 600 || book.title.length > 600 ||
        (book.subtitle != null && typeof book.subtitle !== 'string') ||
        book.authors.some((name) => typeof name !== 'string') || !Array.isArray(book.series) ||
        typeof asin !== 'string' || asin.length > 600) {
      return reply.code(400).send({ error: 'A catalog book and edition are required' });
    }
    const edition = book.editions.find((entry) => entry?.primaryAsin === asin) ??
      (book.defaultEdition?.primaryAsin === asin ? book.defaultEdition : null);
    if (!edition || !Array.isArray(edition.asins) ||
        (edition.language != null && typeof edition.language !== 'string')) {
      return reply.code(400).send({ error: 'A valid ebook edition is required' });
    }
    const itemId = getEditionLibraryItemId(book, edition);
    const validAsin = /^[A-Z0-9]{10}$/i.test(asin) && edition.asins[0] === asin;
    const validItem = typeof itemId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(itemId);
    if (itemId != null ? !validItem : !validAsin) {
      return reply.code(400).send({ error: 'Select a library item or a catalog edition' });
    }
    if (request.visibleItems && (!itemId || !request.visibleItems.has(itemId))) {
      return reply.code(404).send({ error: 'Unavailable' });
    }
    const item = imports.start(user.id, absToken, book, itemId ? { ...edition, libraryItemId: itemId } : edition,
      !!request.visibleItems);
    if (!visibleBook(request, item)) return reply.code(404).send({ error: 'Unavailable' });
    if (itemId) return reply.code(202).send({ item });
    const audio = saved.get(user.id, book.id)?.unstartedGrab;
    if (audio?.status === 'ready' && audio.libraryItemId) {
      imports.attached(user.id, absToken, book.id, audio.asins[0], audio.libraryItemId);
    }
    return reply.code(202).send({ item });
  });

  app.post<{ Querystring: { id: string } }>('/api/ebooks/retry', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    const item = imports.retry(user.id, absToken, request.query.id ?? '', !!request.visibleItems);
    if (!item || !visibleBook(request, item)) return reply.code(404).send({ error: 'Ebook import is unavailable' });
    return reply.code(202).send({ item });
  });

  app.get<{ Querystring: { id: string; revision?: string } }>('/api/ebooks/chapters', { preHandler }, async (request, reply) => {
    const chapters = imports.chapters(request.session!.user.id, request.query.id ?? '', request.query.revision);
    if (!chapters) return reply.code(404).send({ error: 'Readable chapters are unavailable' });
    return reply.header('Cache-Control', 'private, no-store').send({ chapters });
  });

  app.get<{ Querystring: { id: string; revision?: string } }>('/api/ebooks/file', { preHandler }, async (request, reply) => {
    const file = imports.asset(request.session!.user.id, request.query.id ?? '', request.query.revision);
    if (!file) return reply.code(404).send({ error: 'Ebook is unavailable' });
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="book.${file.format}"`)
      .type(file.format === 'pdf' ? 'application/pdf' : 'application/epub+zip')
      .send(Buffer.from(file.bytes));
  });
}
