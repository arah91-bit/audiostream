import { SeriesGrabs } from '../services/series-grabs.js';
import type { EbookImports } from '../services/ebook-imports.js';
import type { DiscoveryCandidate } from '../services/discovery-grouping.js';
import { personalGrabId } from '../services/personal-grab.js';
import type { HardcoverClient } from '../clients/hardcover.js';
import { grabMatchesEdition, isWorkRecording } from '@audiostream/shared';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { CatalogBook, Edition, GrabJob } from '@audiostream/shared';
import type { AudiobookDbClient } from '../clients/audiobookdb.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { upcomingRecordingRelease, type RecordingRequests } from '../services/recording-requests.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

function withSeriesSelection(job: GrabJob, saved?: GrabJob | null): GrabJob {
  if (!saved?.seriesGrabId) return job;
  return { ...job, seriesGrabId: saved.seriesGrabId, seriesGrabOrder: saved.seriesGrabOrder };
}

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
  ebooks?: EbookImports,
): void {
  let finished = false;
  let unsubscribe: (() => void) | null = null;
  unsubscribe = orchestrator.subscribe(jobId, (updated) => {
    try {
      if (updated.status === 'ready' && updated.libraryItemId && updated.asins[0]) {
        ebooks?.attached(userId, absToken, targetBook.id, updated.asins[0], updated.libraryItemId);
      }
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
  hardcover: HardcoverClient,
  alternatives: (candidate: DiscoveryCandidate, id: string, alreadyReady: (edition: Edition) => boolean) => Promise<DiscoveryCandidate[]>,
  loadSeries: (token: string, series: string, acquiring: boolean) => Promise<CatalogBook[] | null>,
  ebooks?: EbookImports,
): SeriesGrabs {
  const requireAuth = makeAuthGuard(config);
  const seriesGrabs = new SeriesGrabs(savedStore, recordingRequests, orchestrator, ebooks);
  app.addHook('onClose', async () => seriesGrabs.close());

  app.post<{ Body: { series?: string; bookIds?: string[] } }>(
    '/api/jobs/grab-series',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { series, bookIds } = request.body ?? {};
      if (typeof series !== 'string' || !series.trim() || series.length > 500) {
        return reply.code(400).send({ error: 'Series title is required' });
      }
      if (bookIds !== undefined && (!Array.isArray(bookIds) ||
        bookIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 500))) {
        return reply.code(400).send({ error: 'Invalid series selection' });
      }
      const { absToken, user } = request.session!;
      const catalog = await loadSeries(absToken, series.trim(), true);
      if (!catalog) return reply.code(503).send({ error: 'Series catalog temporarily unavailable' });
      return { jobs: seriesGrabs.enqueue(user.id, absToken, catalog, bookIds && new Set(bookIds)) };
    }
  );

  app.post<{ Body: { title?: string; asins?: string[]; book?: CatalogBook; source?: GrabJob['source']; play?: boolean; allowLanguageFallback?: boolean } }>(
    '/api/jobs/grab',
    { preHandler: requireAuth },
    async (request, reply) => {
      const rawTitle = request.body?.title;
      if (typeof rawTitle !== 'string' || !rawTitle.trim() || rawTitle.length > 500) {
        return reply.code(400).send({ error: 'A valid title is required' });
      }
      const title = rawTitle.trim();
      const submittedAsins = request.body?.asins === undefined ? [] : request.body.asins;
      if (!Array.isArray(submittedAsins)) return reply.code(400).send({ error: 'Valid ASINs are required' });
      if (submittedAsins.some((asin) => typeof asin !== 'string' || !/^[A-Z0-9]{10}$/i.test(asin))) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const asins = submittedAsins.map((asin) => asin.toUpperCase());
      if (new Set(asins).size !== asins.length) return reply.code(400).send({ error: 'Select each ASIN only once' });
      let source = request.body?.source;
      const validSource = source && (source.provider === 'librivox'
        ? typeof source.recordingId === 'string' && /^\d{1,16}$/.test(source.recordingId)
        : isWorkRecording(source) && typeof source.workId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(source.workId) && typeof source.recordingId === 'string' &&
          /^[A-Za-z0-9_-]{1,64}$/.test(source.recordingId));
      if (source !== undefined && (!validSource || submittedAsins.length)) {
        return reply.code(400).send({ error: 'Select one valid catalog recording' });
      }
      if (isWorkRecording(source)) {
        source = { provider: source.provider, workId: source.workId, recordingId: source.recordingId };
      } else if (source?.provider === 'librivox') {
        source = { provider: source.provider, recordingId: source.recordingId };
      }
      if (!source && asins.length === 0) {
        return reply.code(400).send({ error: 'Valid ASINs are required' });
      }
      const play = request.body?.play;
      if (play !== undefined && typeof play !== 'boolean') {
        return reply.code(400).send({ error: 'Play must be a boolean' });
      }
      if (play === false) {
        return reply.code(409).send({ error: 'Acquisition starts when the recording is played' });
      }

      const external = isWorkRecording(source) ? source : undefined;
      const catalog = external?.provider === 'hardcover' ? hardcover : audiobookDb;
      const workTitle = request.body?.book?.title;
      const query = external?.provider === 'hardcover' && typeof workTitle === 'string' && workTitle.length <= 256 ? workTitle : title;
      const identity = { asins, source };
      const defaultEdition = request.body?.book?.defaultEdition;
      const matchesDefault = source
        ? Array.isArray(defaultEdition?.sources) && defaultEdition.sources.some(entry =>
          entry?.provider === source.provider && entry.recordingId === source.recordingId &&
          (!isWorkRecording(source) || (isWorkRecording(entry) && entry.workId === source.workId)))
        : Array.isArray(defaultEdition?.asins) && defaultEdition.asins.length === asins.length &&
          defaultEdition.asins.every((asin, index) => asin === asins[index]);
      const allowFallback = request.body.allowLanguageFallback === true ||
        (request.body.allowLanguageFallback === undefined && matchesDefault);
      const localRecordingKnown = orchestrator.hasPersonalRecording(identity);
      const needsAsinEvidence = !source && (!localRecordingKnown || allowFallback) &&
        (orchestrator.canAcquirePersonal(identity) || orchestrator.canAcquirePublicTorbox() ||
          orchestrator.canAcquireTorbox());
      const verified = external && (!localRecordingKnown || allowFallback)
        ? (await catalog.search(query).catch(() => [])).find(({ book }) =>
          book.defaultEdition.sources?.some((entry) => isWorkRecording(entry) && entry.provider === external.provider &&
            entry.workId === external.workId && entry.recordingId === external.recordingId)) ?? null
        : !source ? await orchestrator.verifyAsinRecording(title, asins) : null;

      const sourceId = source?.provider === 'librivox' ? `librivox::${source.recordingId}`
        : external ? `${external.provider}::${external.workId}::${external.recordingId}` : undefined;
      const fallback = fallbackCatalogBook(title, sourceId ? [sourceId] : asins);
      if (source) {
        fallback.defaultEdition = { ...fallback.defaultEdition, id: sourceId, asins: [], sources: [source], partCount: 1 };
        fallback.editions = [fallback.defaultEdition];
      }
      const targetBook = verified
        ? { ...verified.book, id: external || needsAsinEvidence ? verified.book.id : fallback.id }
        : fallback;
      // Preserve the listener's existing Saved card. Acquisition and recording
      // request identity always come from the validated selection and server evidence.
      const savedId = request.body?.book?.id;
      let savedBook = typeof savedId === 'string' && savedId.trim() && savedId.length <= 500
        ? { ...targetBook, id: savedId } : targetBook;
      const userId = request.session!.user.id;
      const absToken = request.session!.absToken;
      let unavailableReason: string | undefined;
      const releaseAt = upcomingRecordingRelease(verified?.book.defaultEdition.releaseDate);
      let job = releaseAt ? null : await orchestrator.startRecording(title, asins, source, verified, {
        absToken,
        onExcludedLanguage: code => {
          const name = /^[a-z]{2,3}$/i.test(code) ? new Intl.DisplayNames(['en'], { type: 'language' }).of(code) : code;
          unavailableReason = `The active language profile excludes ${name}. Select another edition.`;
        },
        onStart: (started) => recordingRequests.startGrab(userId, savedBook, started),
      });
      let resolvedBook: CatalogBook | undefined;
      if (!job && verified && unavailableReason && allowFallback) {
        const seen = new Set<string>([JSON.stringify(source ?? asins)]);
        const ready = savedStore.list(userId).flatMap(item => item.unstartedGrab?.status === 'ready' && item.unstartedGrab.libraryItemId ? [item.unstartedGrab] : []);
        for (const candidate of await alternatives(verified, personalGrabId(identity), edition => ready.some(job => grabMatchesEdition(job, edition)))) {
          const edition = candidate.book.defaultEdition;
          const alternateSource = edition.asins.length ? undefined : edition.sources?.find(s => isWorkRecording(s) || s.provider === 'librivox');
          const key = JSON.stringify(alternateSource ?? edition.asins);
          if (seen.has(key)) continue;
          seen.add(key);
          const replacement = { ...candidate.book, id: savedBook.id, defaultEdition: edition, editions: [edition, ...candidate.book.editions.filter(e => e.primaryAsin !== edition.primaryAsin)] };
          job = await orchestrator.startRecording(edition.title, edition.asins, alternateSource, candidate, {
            absToken, onStart: started => recordingRequests.startGrab(userId, replacement, started),
          });
          if (job) {
            resolvedBook = savedBook = replacement;
            break;
          }
        }
      }
      if (!job) {
        const key = createHash('sha256').update(JSON.stringify(source ?? asins)).digest('hex');
        job = {
          id: `grab-unavailable-${key}`, title: targetBook.title, asins, source,
          status: 'failed', progress: 0, libraryItemId: null,
          message: unavailableReason ?? (external && !verified ? 'The selected recording could not be verified.' : 'Acquisition is unavailable.'),
        };
        recordingRequests.startGrab(userId, savedBook, job);
        job = await recordingRequests.captureFailure(job, releaseAt);
        savedStore.updateGrab(userId, savedBook, job);
      } else {
        bindSavedGrabUpdates(orchestrator, savedStore, userId, savedBook, job.id, absToken, ebooks);
      }
      return { job, ...(resolvedBook && { resolvedBook }) };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore.getByJobId(userId, request.params.id);
      if (!savedEntry) return reply.code(404).send({ error: 'Job not found' });
      const grab = savedEntry.unstartedGrab;
      if (grab?.seriesGrabOrder !== undefined) seriesGrabs.resume(userId, request.session!.absToken);
      const job = grab?.status === 'queued' ? grab : await orchestrator.resolveOrRehydrateJob(grab?.id ?? request.params.id, {
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry.unstartedGrab,
        authors: savedEntry.book.authors,
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      savedStore.updateGrab(userId, savedEntry.book, job);
      return { job: withSeriesSelection(job, grab) };
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id/events',
    { preHandler: requireAuth },
    async (request, reply) => {
      const userId = request.session!.user.id;
      const savedEntry = savedStore.getByJobId(userId, request.params.id);
      if (!savedEntry) return reply.code(404).send({ error: 'Job not found' });
      const grab = savedEntry.unstartedGrab;
      if (grab?.seriesGrabOrder !== undefined) seriesGrabs.resume(userId, request.session!.absToken);
      const job = grab?.status === 'queued' ? grab : await orchestrator.resolveOrRehydrateJob(grab?.id ?? request.params.id, {
        absToken: request.session!.absToken,
        fallbackGrab: savedEntry.unstartedGrab,
        authors: savedEntry.book.authors,
      });
      if (!job) {
        return reply.code(404).send({ error: 'Job not found' });
      }
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const send = (data: GrabJob) => {
        reply.raw.write(`data: ${JSON.stringify(withSeriesSelection(data, grab))}\n\n`);
      };

      if (job.status === 'ready' || job.status === 'failed' || !orchestrator.getJob(job.id)) {
        savedStore.updateGrab(userId, savedEntry.book, job);
        send(job);
        reply.raw.end();
        return;
      }

      bindSavedGrabUpdates(orchestrator, savedStore, userId, savedEntry.book, job.id, request.session!.absToken, ebooks);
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
        reply.raw.write('event: heartbeat\ndata: {}\n\n');
      }, 15000);

      request.raw.on('close', cleanup);
    }
  );
  return seriesGrabs;
}
