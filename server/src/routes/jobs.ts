import type { FastifyInstance } from 'fastify';
import type { CatalogBook, Edition } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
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
  savedStore?: SavedStore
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
      const job = await orchestrator.startGrab(
        title,
        asins,
        request.session!.user.username
      );

      if (savedStore) {
        const userId = request.session!.user.id;
        const rawBook = request.body?.book;
        const targetBook =
          rawBook && typeof rawBook.id === 'string' && rawBook.id.trim()
            ? rawBook
            : fallbackCatalogBook(title, asins);

        savedStore.upsertGrab(userId, targetBook, job);
        let unsubscribe = () => {};
        unsubscribe = orchestrator.subscribe(job.id, (updated) => {
          try {
            savedStore.upsertGrab(userId, targetBook, updated);
          } catch {
            unsubscribe();
            return;
          }
          if (updated.status === 'ready' || updated.status === 'failed') {
            unsubscribe();
          }
        });
      }

      return { job };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id/events',
    { preHandler: requireAuth },
    async (request, reply) => {
      const job = orchestrator.getJob(request.params.id);
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const send = (data: unknown) => {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      const unsubscribe = orchestrator.subscribe(request.params.id, (updated) => {
        send(updated);
        if (updated.status === 'ready' || updated.status === 'failed') {
          cleanup();
          reply.raw.end();
        }
      });

      const heartbeat = setInterval(() => {
        reply.raw.write(': keepalive\n\n');
      }, 15000);

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      request.raw.on('close', cleanup);
      return reply;
    }
  );
}
