import type { FastifyInstance } from 'fastify';
import { getEditionLibraryItemId, type CatalogBook } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { isValidCatalogBook } from '../lib/validation.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { readEpubImage } from '../services/ebook-files.js';
import type { EbookImports } from '../services/ebook-imports.js';

export function registerEbookRoutes(app: FastifyInstance, config: AppConfig, imports: EbookImports, saved: SavedStore, readerEnabled = () => true) {
  const preHandler = makeAuthGuard(config);

  app.get('/api/ebooks', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    reply.header('Cache-Control', 'private, no-store');
    for (const entry of saved.list(user.id)) {
      const audio = entry.unstartedGrab;
      if (audio?.status === 'ready' && audio.libraryItemId) {
        imports.attached(user.id, absToken, entry.book.id, audio.asins[0], audio.libraryItemId);
      }
    }
    return { items: imports.list(user.id, absToken), enabled: readerEnabled() };
  });

  app.get<{ Querystring: { itemId: string } }>('/api/ebooks/attached', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    const itemId = request.query.itemId;
    const item = typeof itemId === 'string' && itemId.length < 120
      ? await imports.openAttachment(user.id, absToken, itemId) : null;
    return reply.header('Cache-Control', 'private, no-store').send({ item });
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
        (edition.sources != null && (!Array.isArray(edition.sources) || edition.sources.some(source => !source))) ||
        (edition.language != null && typeof edition.language !== 'string')) {
      return reply.code(400).send({ error: 'A valid ebook edition is required' });
    }
    const itemId = getEditionLibraryItemId(book, edition);
    const validAsin = /^[A-Z0-9]{10}$/i.test(asin) && edition.asins[0] === asin;
    const validItem = typeof itemId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(itemId);
    if (itemId != null ? !validItem : !validAsin) {
      return reply.code(400).send({ error: 'Select a library item or a catalog edition' });
    }
    const item = imports.start(user.id, absToken, book, itemId ? { ...edition, libraryItemId: itemId } : edition);
    if (itemId) return reply.code(202).send({ item });
    const audio = saved.get(user.id, book.id)?.unstartedGrab;
    if (audio?.status === 'ready' && audio.libraryItemId) {
      imports.attached(user.id, absToken, book.id, audio.asins[0], audio.libraryItemId);
    }
    return reply.code(202).send({ item });
  });

  app.post<{ Querystring: { id: string } }>('/api/ebooks/retry', { preHandler }, async (request, reply) => {
    const { user, absToken } = request.session!;
    const item = imports.retry(user.id, absToken, request.query.id ?? '');
    if (!item) return reply.code(404).send({ error: 'Ebook import is unavailable' });
    return reply.code(202).send({ item });
  });

  app.get<{ Querystring: { id: string; revision?: string } }>('/api/ebooks/chapters', { preHandler }, async (request, reply) => {
    const chapters = await imports.readerChapters(request.session!.user.id, request.query.id ?? '', request.session!.absToken);
    if (request.query.revision && imports.readerAsset(request.session!.user.id, request.query.id)?.revision !== request.query.revision)
      return reply.code(409).send({ error: 'Ebook changed' });
    if (!chapters) return reply.code(404).send({ error: 'Readable chapters are unavailable' });
    return reply.header('Cache-Control', 'private, no-store').send({ chapters });
  });

  app.get<{ Querystring: { id: string; chapter: string; index: string } }>('/api/ebooks/image', { preHandler }, async (request, reply) => {
    const { id, chapter, index } = request.query;
    if (typeof id !== 'string' || !/^\d{1,5}$/.test(chapter) || !/^\d{1,5}$/.test(index)) {
      return reply.code(404).send({ error: 'Image unavailable' });
    }
    const user = request.session!.user.id;
    const item = imports.asset(user, id);
    if (!item || item.format !== 'epub') return reply.code(404).send({ error: 'Image unavailable' });
    const path = imports.chapters(user, id)?.[Number(chapter)]?.epub?.images[Number(index)]?.path;
    const image = path ? await readEpubImage(Buffer.from(item.bytes), path).catch(() => null) : null;
    if (!image) return reply.code(404).send({ error: 'Image unavailable' });
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .type(image.type).send(image.data);
  });

  app.get<{ Querystring: { id: string; revision?: string } }>('/api/ebooks/file', { preHandler }, async (request, reply) => {
    const file = imports.asset(request.session!.user.id, request.query.id ?? '');
    if (request.query.revision && imports.readerAsset(request.session!.user.id, request.query.id)?.revision !== request.query.revision)
      return reply.code(409).send({ error: 'Ebook changed' });
    if (!file) return reply.code(404).send({ error: 'Ebook is unavailable' });
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="book.${file.format}"`)
      .type(file.format === 'pdf' ? 'application/pdf' : 'application/epub+zip')
      .send(Buffer.from(file.bytes));
  });
}
