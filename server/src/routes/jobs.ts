import type { FastifyInstance } from 'fastify';
import type { CatalogBook, Edition } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { EbookImports } from '../services/ebook-imports.js';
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

function bindSavedGrabUpdates(
  orchestrator: GrabOrchestrator,
  savedStore: SavedStore,
  userId: string,
  targetBook: CatalogBook,
  jobId: string,
  onReady?: (itemId: string, asin: string) => void,
): void {
  let finished = false;
  let unsubscribe: (() => void) | null = null;
  unsubscribe = orchestrator.subscribe(jobId, (updated) => {
    if (updated.status === 'ready' && updated.libraryItemId) {
      onReady?.(updated.libraryItemId, updated.asins[0]);
    }
    try {
      if (!savedStore.updateGrab(userId, targetBook, updated)) {
        finished = true;
        unsubscribe?.();
        return;
      }
    } catch {
      finished = true;
      unsubscribe?.();
      return;
    }
    if (updated.status === 'ready' || updated.status === 'failed') {
      finished = true;
      unsubscribe?.();
    }
  });
  if (finished) {
    unsubscribe();
  }
}

export function registerJobRoutes(
  app: FastifyInstance,
  orchestrator: GrabOrchestrator,
  config: AppConfig,
  savedStore?: SavedStore,
  ebooks?: EbookImports,
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Body: { title?: string; asins?: string[]; book?: CatalogBook } }>(
    '/api/jobs/grab',
    { preHandler: requireAuth },
    async (request, reply) => {
      if (config.mode === 'standalone' && !config.independentSpokarr) {
        return reply.code(503).send({ error: 'Acquisition is unavailable. Your library is still playable.' });
      }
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

      const job = await orchestrator.startGrab(
        title,
        asins,
        request.session!.user.username,
        {
          absToken: request.session!.absToken,
          authors: targetBook.authors,
        }
      );

      if (rawBook && ebooks) {
        try {
          ebooks.pairNewRecording(request.session!.user.id, request.session!.absToken, rawBook, asins[0]);
        } catch {
          request.log.warn('Could not start the companion ebook import.');
        }
      }
      if (savedStore) {
        const userId = request.session!.user.id;
        savedStore.startGrab(userId, targetBook, job);
        bindSavedGrabUpdates(
          orchestrator,
          savedStore,
          userId,
          targetBook,
          job.id,
          (itemId, asin) => ebooks?.attached(userId, request.session!.absToken, targetBook.id, asin, itemId),
        );
      }

      return { job };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore?.getByJobId(userId, request.params.id);
      const job = await orchestrator.resolveOrRehydrateJob(request.params.id, {
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry?.unstartedGrab ?? null,
        authors: savedEntry?.book.authors ?? [],
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      if (savedStore && savedEntry) {
        bindSavedGrabUpdates(
          orchestrator,
          savedStore,
          userId,
          savedEntry.book,
          job.id,
          (itemId, asin) => ebooks?.attached(userId, request.session!.absToken, savedEntry.book.id, asin, itemId),
        );
      }
      return { job };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id/events',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore?.getByJobId(userId, request.params.id);
      const job = await orchestrator.resolveOrRehydrateJob(request.params.id, {
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry?.unstartedGrab ?? null,
        authors: savedEntry?.book.authors ?? [],
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      if (savedStore && savedEntry) {
        bindSavedGrabUpdates(
          orchestrator,
          savedStore,
          userId,
          savedEntry.book,
          job.id,
          (itemId, asin) => ebooks?.attached(userId, request.session!.absToken, savedEntry.book.id, asin, itemId),
        );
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

      unsubscribe = orchestrator.subscribe(job.id, (updated) => {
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
        reply.raw.write(': keepalive\n\n');
      }, 15000);

      request.raw.on('close', cleanup);
    }
  );
}
