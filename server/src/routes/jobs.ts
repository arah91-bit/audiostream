import type { FastifyInstance } from 'fastify';
import { canGrabSeriesBook, type CatalogBook, type Edition, type GrabJob } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrClient } from '../clients/spokarr.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { loadSeriesCatalog } from '../services/catalog.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

function fallbackCatalogBook(title: string, asins: string[]): CatalogBook {
  const edition: Edition = {
    asins,
    primaryAsin: asins[0],
    title,
    narrators: [],
    isGraphicAudio: false,
    isUnabridged: false,
    isUsaRegion: false,
    releaseDate: null,
    minutes: null,
    partCount: asins.length,
    coverUrl: null,
    libraryItemId: null,
  };
  return {
    id: `grab::${asins[0]}`,
    title,
    subtitle: null,
    authors: [],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: edition,
    editions: [edition],
  };
}

export function registerJobRoutes(
  app: FastifyInstance,
  orchestrator: GrabOrchestrator,
  config: AppConfig,
  { savedStore, abs, spokarr }: { savedStore: SavedStore; abs: AbsClient; spokarr: SpokarrClient }
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Body: { title?: string; asins?: string[]; book?: CatalogBook } }>(
    '/api/jobs/grab',
    { preHandler: requireAuth },
    async (request, reply) => {
      const title = (request.body?.title ?? 'Audiobook').trim();
      const asins = (request.body?.asins ?? []).filter((a) =>
        /^[A-Z0-9]{10}$/i.test(a)
      );
      if (asins.length === 0) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const rawBook = request.body?.book;
      const targetBook =
        rawBook && typeof rawBook.id === 'string' && rawBook.id.trim()
          ? rawBook
          : fallbackCatalogBook(title, asins);

      const userId = request.session!.user.id;
      const job = orchestrator.startGrab(
        title,
        asins,
        request.session!.user.username,
        {
          userId,
          absToken: request.session!.absToken,
          authors: targetBook.authors,
        }
      );

      savedStore.upsertGrab(userId, targetBook, job);
      if (job.seriesGrabOrder === undefined) {
        orchestrator.trackSavedGrab(userId, job.id, (updated) => savedStore.upsertGrab(userId, targetBook, updated));
      }

      return { job };
    }
  );

  app.post<{ Body: { series?: unknown; bookIds?: unknown } }>(
    '/api/jobs/grab-series',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { series, bookIds } = request.body ?? {};
      if (typeof series !== 'string' || !series.trim()) {
        return reply.code(400).send({ error: 'Series title is required' });
      }
      if (bookIds !== undefined && (!Array.isArray(bookIds) || bookIds.some((id) => typeof id !== 'string'))) {
        return reply.code(400).send({ error: 'Book selections must be CatalogBook IDs' });
      }

      const { absToken, user } = request.session!;
      const catalog = await loadSeriesCatalog(abs, spokarr, absToken, series.trim());
      const saved = savedStore.list(user.id);
      const storeUpdate = (book: CatalogBook, job: GrabJob) =>
        savedStore.upsertGrab(user.id, book, job);
      orchestrator.restoreSeriesGrabs(saved, storeUpdate, user.id, absToken, user.username);
      const savedGrabs = new Map(saved.map((item) => [item.id, item.unstartedGrab]));
      const selected = bookIds === undefined ? null : new Set(bookIds);
      const today = new Date(Date.now()).toISOString().slice(0, 10);
      let order = saved.reduce((max, item) => Math.max(max, item.unstartedGrab?.seriesGrabOrder ?? 0), 0);
      const jobs = catalog.flatMap((book) => {
        if ((selected && !selected.has(book.id)) || !canGrabSeriesBook(book, today)) return [];
        const existing = savedGrabs.get(book.id);
        if (existing?.status === 'ready') return [];
        const job = orchestrator.startGrab(book.title, book.defaultEdition.asins, user.username, {
          userId: user.id,
          absToken,
          authors: book.authors,
          seriesGrabOrder: ++order,
        });
        if (!existing || existing.id !== job.id || existing.status === 'failed') {
          storeUpdate(book, job);
          orchestrator.trackSavedGrab(user.id, job.id, (updated) => storeUpdate(book, updated));
        }
        return [{ book, job }];
      });
      return { jobs };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore.getByJobId(userId, request.params.id);
      if (savedEntry?.unstartedGrab?.seriesGrabOrder !== undefined) {
        orchestrator.restoreSeriesGrabs(
          savedStore.list(userId),
          (book, job) => savedStore.upsertGrab(userId, book, job),
          userId,
          request.session!.absToken,
          request.session!.user.username
        );
      }
      const job = await orchestrator.resolveOrRehydrateJob(request.params.id, {
        userId,
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry?.unstartedGrab ?? null,
        authors: savedEntry?.book.authors ?? [],
        requestedByUsername: request.session!.user.username,
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      if (savedEntry && job.seriesGrabOrder === undefined) {
        orchestrator.trackSavedGrab(userId, job.id, (updated) => savedStore.upsertGrab(userId, savedEntry.book, updated));
      }
      return { job };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id/events',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore.getByJobId(userId, request.params.id);
      if (savedEntry?.unstartedGrab?.seriesGrabOrder !== undefined) {
        orchestrator.restoreSeriesGrabs(
          savedStore.list(userId),
          (book, job) => savedStore.upsertGrab(userId, book, job),
          userId,
          request.session!.absToken,
          request.session!.user.username
        );
      }
      const job = await orchestrator.resolveOrRehydrateJob(request.params.id, {
        userId,
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry?.unstartedGrab ?? null,
        authors: savedEntry?.book.authors ?? [],
        requestedByUsername: request.session!.user.username,
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      if (savedEntry && job.seriesGrabOrder === undefined) {
        orchestrator.trackSavedGrab(userId, job.id, (updated) => savedStore.upsertGrab(userId, savedEntry.book, updated));
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const send = (data: unknown) => {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        unsubscribe?.();
      };

      unsubscribe = orchestrator.subscribe(userId, job.id, (updated) => {
        if (closed) return;
        send(updated);
        if (updated.status === 'ready' || updated.status === 'failed') {
          cleanup();
          reply.raw.end();
        }
      });

      if (closed) {
        unsubscribe();
        return;
      }

      heartbeat = setInterval(() => {
        if (closed || reply.raw.destroyed) return;
        reply.raw.write('event: heartbeat\ndata: {}\n\n');
      }, 15_000);
      heartbeat.unref?.();

      request.raw.on('close', cleanup);
    }
  );
}
