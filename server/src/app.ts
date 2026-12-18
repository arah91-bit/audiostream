import { EbookIndexers } from './services/ebook-indexers.js';
import { registerPassageRoutes } from './routes/passages.js';
import { registerOwnerEbookRoutes } from './routes/owner-ebooks.js';
import { registerEbookRoutes } from './routes/ebooks.js';
import { EbookImports } from './services/ebook-imports.js';
import { ebookCatalogsFromEnvironment } from './services/ebook-sources.js';
import { ollamaConnection, passageSyncSettings, speechConnection } from './lib/passage-sync-connection.js';
import { seriesMetadataSources } from './lib/series-metadata-sources.js';
import { registerReports } from './routes/reports.js';
import { GroupingCorrectionStore } from './db/grouping-correction-store.js';
import { registerGroupingCorrectionRoutes } from './routes/grouping-corrections.js';
import { GoogleBooksClient, googleBooksApiKeySetting } from './clients/google-books.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { AbsClient } from './clients/abs.js';
import { AudnexusClient, audnexusSettings } from './clients/audnexus.js';
import { LibrivoxClient, librivoxSetting } from './clients/librivox.js';
import { AudiobookDbClient, audiobookDbSettings, validateAudiobookDbSettings } from './clients/audiobookdb.js';
import { HardcoverClient, hardcoverSettings, validateHardcoverSettings } from './clients/hardcover.js';
import { sabnzbdConnection, sabnzbdSettings } from './clients/local-sabnzbd.js';
import { personalProwlarrConnection, personalProwlarrSettings } from './clients/personal-prowlarr.js';
import { createQBittorrentAdapter, personalTorrentConnection, personalTorrentImportConnection, personalTorrentSettings } from './clients/local-qbittorrent.js';
import { SpokarrClient } from './clients/spokarr.js';
import { publicProwlarrConnection, publicProwlarrSettings, validatePublicProwlarr } from './clients/public-prowlarr.js';
import { torboxApiKeySetting } from './clients/torbox.js';
import { PersonalGrab } from './services/personal-grab.js';
import { createSabnzbdAdapter } from './services/sabnzbd-acquisition.js';
import { StagedAudioPublisher } from './services/staged-audio-publisher.js';
import { TorboxAccount, TorboxPublic } from './services/torbox-account.js';
import { loadConfig, type AppConfig } from './config.js';
import { QualityProfileStore } from './db/quality-profile-store.js';
import { registerQualityProfileRoutes } from './routes/quality-profiles.js';
import { BookSettingsStore } from './db/book-settings-store.js';
import { NotesStore } from './db/notes-store.js';
import { PreferencesStore } from './db/preferences-store.js';
import { QueueStore } from './db/queue-store.js';
import { RatingsStore } from './db/ratings-store.js';
import { SavedStore } from './db/saved-store.js';
import { SeriesNotesStore } from './db/series-notes-store.js';
import { openDatabase } from './db/sqlite.js';
import { audiobookshelfConnection, audiobookshelfSettings } from './lib/audiobookshelf-connection.js';
import { InstallationConfiguration, listenerUrlSetting } from './lib/installation-configuration.js';
import { pushbulletConnection, pushbulletSetting } from './lib/pushbullet-connection.js';
import { makeOwnerGuard, OwnerAccess } from './lib/owner-access.js';
import { spokarrConnection, spokarrSettings } from './lib/spokarr-connection.js';
import { registerOwnerConfigurationRoutes } from './routes/owner-configuration.js';
import { registerOwnerRoutes } from './routes/owner.js';
import { registerAuthSessionHooks } from './lib/auth-guard.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerBookSettingsRoutes } from './routes/book-settings.js';
import { registerBookmarkRoutes } from './routes/bookmarks.js';
import { registerBrowseRoutes } from './routes/browse.js';
import { bilingualTitle } from './clients/open-library.js';
import { languageAlternatives } from './services/language-alternatives.js';
import { registerEventRoutes } from './routes/events.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerNotesRoutes } from './routes/notes.js';
import { registerPlayerRoutes } from './routes/player.js';
import { registerPreferencesRoutes } from './routes/preferences.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerQueueRoutes } from './routes/queue.js';
import { registerRecordingRequestRoutes } from './routes/recording-requests.js';
import { RecordingRequests } from './services/recording-requests.js';
import { registerRatingsRoutes } from './routes/ratings.js';
import { registerSavedRoutes } from './routes/saved.js';
import { registerSeriesNotesRoutes } from './routes/series-notes.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerSyncRoutes } from './routes/sync.js';
import { confirmedRecording, searchOptionalCatalogs, spokarrDiscoveryCandidates } from './services/catalog.js';
import { SpokarrManualGrab } from './services/spokarr-manual-grab.js';
import { LibrivoxPublisher } from './services/librivox-publisher.js';
import { MultipartPublisher } from './services/multipart-publisher.js';
import { AbsEvents } from './services/abs-events.js';
import { GrabOrchestrator } from './services/orchestrator.js';
import { makePlaybackProgressReconciler } from './services/playback-progress.js';
import { PushbulletAlerts } from './services/pushbullet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(
  fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as { version: string };

export interface BuildAppOptions {
  config?: AppConfig;
  initialInstallationSettings?: Readonly<Record<string, string>>;
  db?: DatabaseSync;
  abs?: AbsClient;
  spokarr?: SpokarrClient;
  grabPollIntervalMs?: number;
  logger?: boolean;
}

/**
 * Builds the Fastify BFF instance with all routes and SQLite stores wired.
 */
export async function buildApp(
  options: BuildAppOptions = {}
): Promise<FastifyInstance> {
  const config = { ...(options.config ?? loadConfig()) };
  const db = options.db ?? openDatabase(config.dbPath);
  const ownerAccess = new OwnerAccess(config.dbPath);
  const app = Fastify({
    logger: options.logger ? {
      serializers: {
        // Record the route pattern without listener searches, titles or IDs.
        req(request: FastifyRequest) {
          return {
            method: request.method, url: request.routeOptions?.url ?? '[unmatched]',
            host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort,
          };
        },
      },
    } : false,
  });

  await app.register(cookie);
  registerAuthSessionHooks(app, config);

  const configuration = new InstallationConfiguration(
    config.dbPath,
    [
      listenerUrlSetting,
      ...passageSyncSettings,
      seriesMetadataSources,
      ...audiobookDbSettings,
      ...audnexusSettings,
      ...hardcoverSettings,
      googleBooksApiKeySetting,
      librivoxSetting,
      ...sabnzbdSettings,
      ...personalProwlarrSettings,
      ...personalTorrentSettings,
      torboxApiKeySetting,
      ...publicProwlarrSettings,
      {
        name: 'sessionSecret',
        file: 'secrets.json',
        defaultValue: config.sessionSecret,
        restartRequired: true,
        parse(value) {
          if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
            throw new Error('Enter a nonempty session secret up to 4096 characters.');
          }
          return value;
        },
      },
      pushbulletSetting(config.pushbulletApiKey),
      ...audiobookshelfSettings(config.absUrl, config.absLibraryId),
      ...spokarrSettings(config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass),
    ],
    (diagnostic) => app.log.warn(diagnostic, 'Rejected installation configuration'),
    (settings) => {
      validateAudiobookDbSettings(settings);
      validateHardcoverSettings(settings);
      validatePublicProwlarr(settings);
    },
    [audiobookshelfConnection, ...(options.spokarr ? [] : [spokarrConnection]), pushbulletConnection,
      ollamaConnection, speechConnection, sabnzbdConnection, publicProwlarrConnection, personalProwlarrConnection, personalTorrentConnection, personalTorrentImportConnection(config.personalTorrentImport)],
    options.initialInstallationSettings,
    (settings) => app.log.info({ settings }, 'Restart AudioStream to apply these settings'),
  );
  await configuration.initialize();
  config.sessionSecret = configuration.snapshot().sessionSecret;
  config.legacyAbsSessionServer = configuration.legacyAbsUrl();
  config.listenerUrl = configuration.snapshot().listenerUrl;
  configuration.subscribe((settings) => {
    config.listenerUrl = settings.listenerUrl;
  });

  // Pin the endpoint to the lifetime of each request and any grab it starts.
  const requestConfiguration = new AsyncLocalStorage<Readonly<Record<string, string>>>();
  const absSettings = () => requestConfiguration.getStore() ?? configuration.snapshot();
  if (!options.abs) {
    config.absSessionServer = () => absSettings().absUrl;
    app.addHook('onRequest', (_request, _reply, done) => {
      requestConfiguration.run(configuration.snapshot(), done);
    });
  }
  const abs = options.abs ?? new AbsClient(config.absUrl, config.absLibraryId, absSettings);
  const alerts = new PushbulletAlerts(() => configuration.snapshot().pushbulletApiKey ?? '', db);
  const ebooks = new EbookImports(db, abs, ebookCatalogsFromEnvironment(), new EbookIndexers(db, absSettings, config), () => {
    const pinned = absSettings();
    const current = configuration.snapshot();
    return pinned.absUrl === current.absUrl && pinned.absLibraryId === current.absLibraryId ? current : undefined;
  }, alerts, () => config.listenerUrl);
  const spokarr = options.spokarr ?? new SpokarrClient(
    configuration.snapshot().spokarrUrl,
    configuration.snapshot().spokarrAdminUser,
    configuration.snapshot().spokarrAdminPass,
  );
  if (!options.spokarr) {
    configuration.subscribe(({ spokarrUrl, spokarrAdminUser, spokarrAdminPass }) => {
      spokarr.setConnection(spokarrUrl, spokarrAdminUser, spokarrAdminPass);
    });
  }
  const savedStore = new SavedStore(db);
  const groupingCorrections = new GroupingCorrectionStore(db);
  const canAcquireSpokarr = () => {
    const { spokarrUrl, spokarrAdminUser, spokarrAdminPass } = configuration.snapshot();
    return Boolean(options.spokarr || (spokarrUrl && spokarrAdminUser && spokarrAdminPass));
  };
  const qualityProfiles = new QualityProfileStore(db);
  const librivox = new LibrivoxClient(() => configuration.snapshot().librivoxEnabled === 'true');
  const audiobookDb = new AudiobookDbClient(() => configuration.snapshot(), version);
  const hardcover = new HardcoverClient(() => configuration.snapshot());
  const optionalCatalogs = [
    audiobookDb,
    new AudnexusClient(() => configuration.snapshot()),
    hardcover,
    librivox,
  ];
  const searchRecordings = async (title: string) => {
    const [spokarrItems, additional] = await Promise.all([
      spokarr.search(title, 50).catch(() => []),
      searchOptionalCatalogs(optionalCatalogs, title),
    ]);
    return [...spokarrDiscoveryCandidates(spokarrItems), ...additional];
  };

  const personal = new PersonalGrab(db, absSettings, [
    ...(config.personalTorrentImport ? [{
      protocol: 'torrent' as const, config: config.personalTorrentImport, fields: personalTorrentConnection.fields,
      create: createQBittorrentAdapter,
    }] : []),
    ...(config.sabnzbdImport ? [{
      protocol: 'usenet' as const, config: config.sabnzbdImport, fields: sabnzbdConnection.fields,
      create: createSabnzbdAdapter,
    }] : []),
  ], options.grabPollIntervalMs, id => qualityProfiles.forRoute(id), searchRecordings);
  const recordingRequests = new RecordingRequests(db, alerts, savedStore, abs);
  const multipart = config.multipart;
  const publisher = multipart && new MultipartPublisher(
    new AbsClient(multipart.absUrl, multipart.targetLibraryId),
    multipart,
    (error) => app.log.warn({ err: error }, 'Multipart publication will be retried'),
  );
  const stagingSpokarr = multipart && new SpokarrClient(
    multipart.spokarrUrl, multipart.spokarrAdminUser, multipart.spokarrAdminPass,
  );
  const librivoxPublisher = config.librivoxImport && new LibrivoxPublisher(
    librivox, config.librivoxImport, absSettings, options.grabPollIntervalMs,
    (error) => app.log.warn({ err: error }, 'LibriVox publication failed'),
  );
  const torbox = config.torboxImport && new TorboxAccount(
    db, new StagedAudioPublisher(config.torboxImport, absSettings, options.grabPollIntervalMs, searchRecordings), absSettings,
    id => qualityProfiles.forRoute(id),
  );
  const publicTorbox = config.torboxImport && new TorboxPublic(
    db, new StagedAudioPublisher(config.torboxImport, absSettings, options.grabPollIntervalMs, searchRecordings), absSettings,
    options.grabPollIntervalMs, id => qualityProfiles.forRoute(id),
  );
  const orchestrator = new GrabOrchestrator(
    spokarr,
    options.grabPollIntervalMs,
    abs,
    (job) => recordingRequests.captureFailure(job),
    multipart && publisher && stagingSpokarr ? {
      spokarr: stagingSpokarr,
      publisher,
      isConfigured: () => {
        const settings = absSettings();
        return settings.absUrl === multipart.absUrl && settings.absLibraryId === multipart.targetLibraryId &&
          settings.spokarrUrl !== multipart.spokarrUrl;
      },
    } : undefined,
    librivoxPublisher,
    new SpokarrManualGrab(spokarr, abs, db, absSettings),
    torbox,
    publicTorbox,
    personal,
    async (title, asins) => {
      const matchesAsins = (edition: ReturnType<typeof spokarrDiscoveryCandidates>[number]['book']['defaultEdition']) =>
        edition.asins.length === asins.length && edition.asins.every((asin, index) => asin.toUpperCase() === asins[index]);
      const select = (candidates: ReturnType<typeof spokarrDiscoveryCandidates>) => candidates.flatMap((candidate) =>
        candidate.book.editions.filter(matchesAsins).map((edition) => ({
          ...candidate, book: { ...candidate.book, defaultEdition: edition },
        })));
      if (canAcquireSpokarr()) {
        const catalog = asins.length > 1 && stagingSpokarr ? stagingSpokarr : spokarr;
        const books = await Promise.all(asins.map((asin) => catalog.getBook(asin))).catch(() => []);
        if (books.length === asins.length && books.every((book, index) => book.asin?.toUpperCase() === asins[index])) {
          const [match] = select(spokarrDiscoveryCandidates(books));
          if (match) return match;
        }
      }
      const matches = select(await searchOptionalCatalogs(optionalCatalogs, title));
      return confirmedRecording(matches);
    },
    db,
    canAcquireSpokarr,
    id => qualityProfiles.forRoute(id),
    (id, title, routes) => qualityProfiles.assign(id, title, routes),
    (id,code,evidence) => qualityProfiles.noteLanguage(id,code,evidence),
  );
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let retrying: Promise<void> | undefined;
  const retryRecordings = () => {
    const token = configuration.snapshot().absApiKey;
    if (!token || retrying) return;
    retrying = recordingRequests.retryDue(token, searchRecordings, orchestrator)
      .catch((err: unknown) => app.log.warn({ err }, 'Automatic recording retry failed'))
      .finally(() => { retrying = undefined; });
  };
  app.addHook('onReady', () => {
    recordingRequests.restoreDownloadQueue();
    retryTimer = setInterval(retryRecordings, 60_000);
    retryTimer.unref();
    for (const job of savedStore.pendingPersonalGrabs()) {
      void orchestrator.restorePersonalGrab(job).catch(() => app.log.warn('Could not restore the personal import'));
    }
    for (const job of savedStore.pendingTorboxGrabs()) {
      void orchestrator.restoreTorboxGrab(job).catch(() => app.log.warn('Could not restore the TorBox import'));
    }
    if (!orchestrator.canAcquireLibrivox()) return;
    for (const job of savedStore.pendingLibrivoxGrabs()) {
      if (job.source?.provider !== 'librivox') continue;
      void orchestrator.startLibrivoxGrab(job.source, job.title).catch((error: unknown) =>
        app.log.warn({ err: error }, 'Could not restore the LibriVox import'));
    }
  });
  app.addHook('onClose', async () => {
    clearInterval(retryTimer);
    await retrying;
    configuration.close();
    orchestrator.close();
    await Promise.all([publisher?.close(), librivoxPublisher?.close(), torbox?.close(), publicTorbox?.close(), personal.close()]);
    await recordingRequests.drain();
    await Promise.all([alerts.drain(), ebooks.close()]);
    db.close();
    ownerAccess.close();
  });
  const preferencesStore = new PreferencesStore(db);
  const queueStore = new QueueStore(db);
  const bookSettingsStore = new BookSettingsStore(db);
  const notesStore = new NotesStore(db);
  const ratingsStore = new RatingsStore(db);
  const seriesNotesStore = new SeriesNotesStore(db);

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/version', async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send({ version });
  });

  const requireOwner = makeOwnerGuard(ownerAccess, abs, config);
  registerReports(app, config, db, requireOwner, version);
  registerOwnerRoutes(app, ownerAccess, requireOwner, db, absSettings);
  registerGroupingCorrectionRoutes(app, requireOwner, groupingCorrections, abs, spokarr, optionalCatalogs,
    () => configuration.snapshot().absApiKey ?? '');
  registerRecordingRequestRoutes(
    app, recordingRequests, config, requireOwner, orchestrator,
    searchRecordings,
    () => configuration.snapshot().absApiKey ?? '',
  );
  registerOwnerConfigurationRoutes(app, configuration, requireOwner);
  registerOwnerEbookRoutes(app, ebooks, requireOwner);
  registerEbookRoutes(app, config, ebooks, savedStore, () => absSettings().webReaderEnabled !== 'false');
  const absEvents = new AbsEvents(absSettings, (userId, token) => orchestrator.libraryChanged(userId, token));
  let eventsSettings = configuration.snapshot();
  configuration.subscribe(settings => {
    if (eventsSettings.absUrl !== settings.absUrl || eventsSettings.absLibraryId !== settings.absLibraryId) {
      absEvents.close();
    }
    eventsSettings = settings;
  });
  registerAuthRoutes(app, abs, config, absEvents);
  registerEventRoutes(app, abs, config, absEvents);
  registerBookSettingsRoutes(app, bookSettingsStore, config);
  registerQualityProfileRoutes(app, qualityProfiles, requireOwner);
  const loadSeries = registerLibraryRoutes(app, abs, spokarr, config, db, optionalCatalogs, () => qualityProfiles.active(),
    new GoogleBooksClient(() => configuration.snapshot().googleBooksApiKey), groupingCorrections,
    () => configuration.snapshot().seriesMetadataSources, canAcquireSpokarr);
  registerBrowseRoutes(app, abs, spokarr, config, db, () => qualityProfiles.active(), groupingCorrections,
    options.abs ? undefined : () => absSettings().absLibraryId);
  const seriesGrabs = registerJobRoutes(app, orchestrator, config, savedStore, recordingRequests, audiobookDb, hardcover,
    (original, id, ready) => languageAlternatives(original, qualityProfiles.forRoute(id), searchRecordings, ready, bilingualTitle), loadSeries, ebooks);
  const reconcileProgress = makePlaybackProgressReconciler(abs, db);
  registerPassageRoutes(app, db, abs, config, ebooks, absSettings, reconcileProgress);
  registerPlayerRoutes(app, abs, config, savedStore, reconcileProgress, db);
  registerPreferencesRoutes(app, preferencesStore, config);
  registerProgressRoutes(app, abs, config, reconcileProgress);
  registerQueueRoutes(app, queueStore, config);
  registerSavedRoutes(app, savedStore, config, orchestrator, recordingRequests, seriesGrabs);
  registerRatingsRoutes(app, ratingsStore, config);
  registerSeriesNotesRoutes(app, seriesNotesStore, config);
  registerBackupRoutes(
    app,
    { notesStore, preferencesStore, savedStore, queueStore, ratingsStore, seriesNotesStore },
    config,
    db
  );
  registerSyncRoutes(
    app,
    { preferencesStore, queueStore, savedStore, bookSettingsStore, notesStore },
    config,
    orchestrator,
    recordingRequests, seriesGrabs,
  );
  registerBookmarkRoutes(app, abs, config);
  registerNotesRoutes(app, notesStore, config);
  registerStatsRoutes(app, abs, config);

  const webDist = path.resolve(__dirname, '../../web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
