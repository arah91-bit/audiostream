import type { FastifyInstance } from 'fastify';
import type { CatalogBook, Edition, GrabJob } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { RecordingRequests } from '../services/recording-requests.js';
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
  absToken: string,
): void {
  let finished = false;
  let unsubscribe: (() => void) | null = null;
  unsubscribe = orchestrator.subscribe(jobId, (updated) => {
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
  }, absToken);
  if (finished) {
    unsubscribe();
  }
}

export function registerJobRoutes(
  app: FastifyInstance,
  orchestrator: GrabOrchestrator,
  config: AppConfig,
  savedStore: SavedStore,
  recordingRequests: RecordingRequests,
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Body: { title?: string; asins?: string[]; book?: CatalogBook; source?: GrabJob['source'] } }>(
    '/api/jobs/grab',
    { preHandler: requireAuth },
    async (request, reply) => {
      const title = (request.body?.title ?? 'Audiobook').trim();
      const asins = (request.body?.asins ?? []).filter((a) =>
        /^[A-Z0-9]{10}$/i.test(a)
      );
      const source = request.body?.source;
      if (source !== undefined && (source?.provider !== 'librivox' ||
        typeof source.recordingId !== 'string' || !/^\d{1,16}$/.test(source.recordingId) || asins.length)) {
        return reply.code(400).send({ error: 'Select one valid LibriVox recording' });
      }
      if (source && !orchestrator.canAcquireLibrivox()) {
        return reply.code(503).send({ error: 'LibriVox import is unavailable' });
      }
      if (!source && asins.length === 0) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const rawBook = request.body?.book;
      let targetBook =
        rawBook && typeof rawBook.id === 'string' && rawBook.id.trim()
          ? rawBook
          : fallbackCatalogBook(title, source ? [`librivox::${source.recordingId}`] : asins);
      if (source) {
        const id = `librivox::${source.recordingId}`;
        const selected = targetBook.editions?.find((edition) => edition.id === id);
        const edition: Edition = {
          ...(selected ?? fallbackCatalogBook(title, [id]).defaultEdition), id, sources: [source], asins: [], primaryAsin: id,
          libraryItemId: null,
        };
        targetBook = {
          ...targetBook, defaultEdition: edition,
          editions: [...(targetBook.editions ?? []).filter((entry) => entry.id !== id), edition],
        };
      }

      const userId = request.session!.user.id;
      const options = {
        absToken: request.session!.absToken,
        authors: targetBook.authors,
        onStart: (started: GrabJob) => recordingRequests.startGrab(userId, targetBook, started),
      };
      const job = source ? await orchestrator.startLibrivoxGrab(source, title, options)
        : await orchestrator.startGrab(title, asins, options);

      if (savedStore) {
        bindSavedGrabUpdates(
          orchestrator,
          savedStore,
          userId,
          targetBook,
          job.id,
          request.session!.absToken,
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
          request.session!.absToken,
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
          request.session!.absToken,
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
