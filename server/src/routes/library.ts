import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { HomeFeed } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import {
  groupCatalogBooks,
  type AbsMatchCandidate,
} from '../services/grouping.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  spokarr: SpokarrClient,
  config: AppConfig
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/home', { preHandler: requireAuth }, async (request) => {
    const token = request.session!.absToken;
    const [shelves, discoverRaw] = await Promise.all([
      abs.getHomeShelves(token),
      spokarr.discover().catch(() => []),
    ]);

    const discoverRows = discoverRaw.slice(0, 5).map((row) => ({
      id: row.id,
      title: row.title,
      items: groupCatalogBooks(row.items).slice(0, 15),
    }));

    const feed: HomeFeed = {
      continueListening: shelves.continueListening,
      recentlyAdded: shelves.recentlyAdded,
      discoverRows,
    };
    return feed;
  });

  app.get<{ Querystring: { q?: string } }>(
    '/api/search',
    { preHandler: requireAuth },
    async (request) => {
      const q = (request.query?.q ?? '').trim();
      if (!q) return { items: [] };

      const token = request.session!.absToken;
      const [absRaw, spokarrRaw] = await Promise.all([
        abs.searchLibrary(token, q).catch(() => []),
        spokarr.search(q, 50).catch(() => []),
      ]);

      const absCandidates: AbsMatchCandidate[] = absRaw.map((item) => ({
        id: item.id,
        title: item.media?.metadata?.title ?? '',
        authorName: item.media?.metadata?.authorName ?? '',
      }));

      const catalog = groupCatalogBooks(spokarrRaw, absCandidates);
      const matchedIds = new Set(
        catalog.map((c) => c.libraryItemId).filter(Boolean)
      );

      // Include any local ABS hits that didn't appear in Audible search
      for (const item of absRaw) {
        if (matchedIds.has(item.id)) continue;
        const meta = item.media?.metadata ?? {};
        const title = meta.title ?? 'Untitled';
        const author = meta.authorName ?? 'Unknown Author';
        const minutes = item.media?.duration
          ? Math.round(item.media.duration / 60)
          : null;
        catalog.unshift({
          id: `abs::${item.id}`,
          title,
          subtitle: meta.subtitle ?? null,
          authors: [author],
          series: meta.seriesName
            ? [{ title: meta.seriesName, seq: null }]
            : [],
          summary: null,
          coverUrl: `/api/covers/${item.id}`,
          inLibrary: true,
          libraryItemId: item.id,
          defaultEdition: {
            asins: meta.asin ? [meta.asin] : [],
            primaryAsin: meta.asin ?? item.id,
            title,
            narrators: meta.narratorName ? [meta.narratorName] : [],
            isGraphicAudio: /graphic\s*audio|dramatiz/i.test(
              `${title} ${meta.narratorName ?? ''}`
            ),
            isUnabridged: true,
            isUsaRegion: true,
            releaseDate: null,
            minutes,
            partCount: 1,
            coverUrl: `/api/covers/${item.id}`,
            libraryItemId: item.id,
          },
          editions: [],
        });
      }

      return { items: catalog };
    }
  );

  app.get<{ Params: { itemId: string } }>(
    '/api/items/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const item = await abs.getItem(
        request.session!.absToken,
        request.params.itemId
      );
      if (!item) return reply.code(404).send({ error: 'Item not found' });
      return { item };
    }
  );

  app.get<{ Params: { itemId: string } }>(
    '/api/covers/:itemId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const res = await abs.fetchCover(
        request.session!.absToken,
        request.params.itemId
      );
      if (!res.ok || !res.body) {
        return reply.code(404).send();
      }
      const contentType = res.headers.get('content-type') ?? 'image/jpeg';
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'private, max-age=86400');
      return reply.send(Readable.fromWeb(res.body as never));
    }
  );
}
