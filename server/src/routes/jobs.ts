import type { FastifyInstance } from 'fastify';
import type { CatalogBook, Edition, GrabJob } from '@audiostream/shared';
import type { AudiobookDbClient } from '../clients/audiobookdb.js';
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
  audiobookDb: AudiobookDbClient,
  canAcquireSpokarr: () => boolean,
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Body: { title?: string; asins?: string[]; book?: CatalogBook; source?: GrabJob['source']; play?: boolean } }>(
    '/api/jobs/grab',
    { preHandler: requireAuth },
    async (request, reply) => {
      const title = typeof request.body?.title === 'string' ? request.body.title.trim() : 'Audiobook';
      const submittedAsins = request.body?.asins ?? [];
      if (!Array.isArray(submittedAsins)) return reply.code(400).send({ error: 'Valid ASINs are required' });
      if (submittedAsins.some((asin) => typeof asin !== 'string' || !/^[A-Z0-9]{10}$/i.test(asin))) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const asins = submittedAsins.map((asin) => asin.toUpperCase());
      if (new Set(asins).size !== asins.length) return reply.code(400).send({ error: 'Select each ASIN only once' });
      let source = request.body?.source;
      const validSource = source && (source.provider === 'librivox'
        ? typeof source.recordingId === 'string' && /^\d{1,16}$/.test(source.recordingId)
        : source.provider === 'audiobookdb' && typeof source.workId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(source.workId) && typeof source.recordingId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(source.recordingId));
      if (source !== undefined && (!validSource || submittedAsins.length)) {
        return reply.code(400).send({ error: 'Select one valid catalog recording' });
      }
      if (source?.provider === 'audiobookdb') {
        source = { provider: source.provider, workId: source.workId, recordingId: source.recordingId };
      } else if (source?.provider === 'librivox') {
        source = { provider: source.provider, recordingId: source.recordingId };
      }
      if (source?.provider === 'librivox' && !orchestrator.canAcquireLibrivox()) {
        return reply.code(503).send({ error: 'LibriVox import is unavailable' });
      }
      if (!source && asins.length === 0) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const rawBook = request.body?.book;
      const external = source?.provider === 'audiobookdb' ? source : null;
      const local = source?.provider !== 'librivox' && orchestrator.canAcquirePersonal({ asins, source });
      if (external && !local && !orchestrator.canAcquireTorbox() && !orchestrator.canAcquirePublicTorbox() && !canAcquireSpokarr()) {
        return reply.code(503).send({ error: 'Spokarr acquisition is unavailable' });
      }
      const localRecordingKnown = local && orchestrator.hasPersonalRecording({ asins, source });
      const candidate = external && !localRecordingKnown ? (await audiobookDb.search(typeof rawBook?.title === 'string' ? rawBook.title : title).catch(() => []))
        .find(({ book }) => book.defaultEdition.sources?.some((entry) => entry.provider === 'audiobookdb' &&
          entry.workId === external.workId && entry.recordingId === external.recordingId)) : undefined;
      if (external && !candidate && !localRecordingKnown) {
        return reply.code(422).send({ error: 'The selected recording could not be verified' });
      }
      let targetBook =
        rawBook && typeof rawBook.id === 'string' && rawBook.id.trim()
          ? rawBook
          : candidate?.book ?? fallbackCatalogBook(title, source ? [`librivox::${source.recordingId}`] : asins);
      if (source?.provider === 'librivox') {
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

      if (candidate) {
        const edition = candidate.book.defaultEdition;
        targetBook = {
          ...targetBook, title: candidate.book.title, authors: candidate.book.authors,
          defaultEdition: edition,
          editions: [...(targetBook.editions ?? []).filter((entry) => !entry.sources?.some((credit) =>
            credit.provider === 'audiobookdb' && credit.workId === external?.workId &&
            credit.recordingId === external.recordingId)), edition],
        };
      }

      const selected = candidate?.book.defaultEdition ?? targetBook.editions?.find((edition) =>
        Array.isArray(edition.asins) && edition.asins.length === asins.length &&
        edition.asins.every((asin, index) => typeof asin === 'string' && asin.toUpperCase() === asins[index].toUpperCase()));
      const allowPublic = !local && orchestrator.canAcquirePublicTorbox() && source?.provider !== 'librivox' && request.body?.play !== false;
      const verified = allowPublic && (candidate || await orchestrator.verifyAsinRecording(title, asins));
      if (verified && !candidate) {
        const edition = verified.book.defaultEdition;
        targetBook = {
          ...targetBook, title: verified.book.title, authors: verified.book.authors, defaultEdition: edition,
          editions: [...(targetBook.editions ?? []).filter((entry) => entry.primaryAsin !== edition.primaryAsin), edition],
        };
      }
      const userId = request.session!.user.id;
      const options = {
        absToken: request.session!.absToken,
        allowCloudFallback: request.body?.play !== false,
        authors: targetBook.authors,
        onStart: (started: GrabJob) => recordingRequests.startGrab(userId, targetBook, started),
      };
      const publicResult = verified ? await orchestrator.startPublicTorboxGrab(
        verified, asins, external ?? undefined, options,
      ) : null;
      if (publicResult?.lookup === 'unavailable') {
        return reply.code(503).send({ error: 'The public acquisition source could not be verified' });
      }
      const accountEdition = verified ? verified.book.defaultEdition : selected;
      const accountJob = !local && !publicResult?.job && accountEdition && source?.provider !== 'librivox' && request.body?.play !== false
        ? await orchestrator.startTorboxGrab(verified ? verified.book : targetBook, accountEdition, asins, external ?? undefined, options)
        : null;
      if (!local && !publicResult?.job && !accountJob && external && !canAcquireSpokarr()) {
        return reply.code(503).send({ error: 'Spokarr acquisition is unavailable' });
      }
      const job = publicResult?.job ?? accountJob ?? (source?.provider === 'librivox'
        ? await orchestrator.startLibrivoxGrab(source, title, options)
        : local && external
          ? await orchestrator.startPersonalGrab({ asins, source: external }, title, candidate ?? null, options)
          : external && candidate
            ? await orchestrator.startManualGrab(external, candidate.book.defaultEdition.title, candidate, options)
            : await orchestrator.startGrab(title, asins, options));
      if (!job) return reply.code(503).send({ error: 'Acquisition is unavailable' });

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
      if (savedEntry) savedStore.updateGrab(userId, savedEntry.book, job);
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
      }, request.session!.absToken);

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
