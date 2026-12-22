import { registerReadingProgress } from './routes/reading-progress.js';
import { EbookIndexers } from './services/ebook-indexers.js';
import { sabnzbdSettings } from './clients/local-sabnzbd.js';
import { personalProwlarrSettings } from './clients/personal-prowlarr.js';
import { personalTorrentSettings } from './clients/local-qbittorrent.js';
import { publicProwlarrSettings, validatePublicProwlarr } from './clients/public-prowlarr.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { AbsClient, normalizeAbsMetadata } from './clients/abs.js';
import { SpokarrClient } from './clients/spokarr.js';
import { loadConfig, type AppConfig } from './config.js';
import { PreferencesStore } from './db/preferences-store.js';
import { QueueStore } from './db/queue-store.js';
import { SavedStore } from './db/saved-store.js';
import { openDatabase } from './db/sqlite.js';
import { audiobookshelfConnection, audiobookshelfSettings } from './lib/audiobookshelf-connection.js';
import { InstallationConfiguration, listenerUrlSetting } from './lib/installation-configuration.js';
import { ollamaConnection, passageSyncSettings, speechConnection } from './lib/passage-sync-connection.js';
import { pushbulletConnection, pushbulletSetting } from './lib/pushbullet-connection.js';
import { makeOwnerGuard, OwnerAccess } from './lib/owner-access.js';
import { spokarrConnection, spokarrSettings } from './lib/spokarr-connection.js';
import { registerOwnerConfigurationRoutes } from './routes/owner-configuration.js';
import { registerOwnerUsers } from './routes/owner-users.js';
import { registerOwnerRoutes } from './routes/owner.js';
import { registerOwnerEbookRoutes } from './routes/owner-ebooks.js';
import { Accounts } from './standalone/accounts.js';
import { LocalMedia } from './standalone/media.js';
import { SessionRollout } from './lib/session-rollout.js';
import { LocalAccess } from './standalone/access.js';
import { sessionExchange } from './standalone/session-import.js';
import { resolveMode } from './standalone/mode.js';
import { localLibrary, ListenerData } from './standalone/library.js';
import { registerStats } from './standalone/stats.js';
import { registerAccountRoutes, registerAuthRoutes } from './routes/auth.js';
import { registerBookmarkRoutes } from './routes/bookmarks.js';
import { registerBrowseRoutes } from './routes/browse.js';
import { registerEbookRoutes } from './routes/ebooks.js';
import { EbookImports } from './services/ebook-imports.js';
import { ebookCatalogsFromEnvironment, type EbookCatalog } from './services/ebook-sources.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerPlayerRoutes } from './routes/player.js';
import { registerPreferencesRoutes } from './routes/preferences.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerQueueRoutes } from './routes/queue.js';
import { registerSavedRoutes } from './routes/saved.js';
import { registerSyncRoutes } from './routes/sync.js';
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
  ebookCatalogs?: EbookCatalog[];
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
  const mode = options.abs ? 'migration' : resolveMode(db, config, options.initialInstallationSettings);
  const standalone = mode === 'standalone';
  config.mode = mode;
  const accounts = new Accounts(db);
  const allowSource = !standalone || !!config.independentSpokarr;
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

  const spokarr = options.spokarr ?? new SpokarrClient(
    config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass,
  );
  const configuration = new InstallationConfiguration(
    config.dbPath,
    [
      listenerUrlSetting,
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
      ...passageSyncSettings,
      ...personalProwlarrSettings, ...publicProwlarrSettings, ...personalTorrentSettings, ...sabnzbdSettings,
      ...audiobookshelfSettings(config.absUrl, config.absLibraryId),
      ...spokarrSettings(config.spokarrUrl, config.spokarrAdminUser, config.spokarrAdminPass),
    ],
    (diagnostic) => app.log.warn(diagnostic, 'Rejected installation configuration'),
    validatePublicProwlarr,
    [
      ...(standalone ? [] : [audiobookshelfConnection]),
      ...(options.spokarr || !allowSource ? [] : [{ ...spokarrConnection(spokarr), optional: standalone }]),
      pushbulletConnection,
      speechConnection,
      ollamaConnection,
    ],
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
  if (!options.abs && !standalone) {
    // A cutover is normally run with the service stopped. Refuse requests
    // to an old process left running after another process commits the switch.
    const currentMode = db.prepare('SELECT mode FROM installation_mode WHERE id=1');
    app.addHook('onRequest', async (_request,reply) => {
      if (currentMode.get()?.mode !== 'migration') {
        return reply.code(503).send({ error: 'Restart AudioStream to finish switching to local playback.' });
      }
    });
    config.absSessionServer = () => absSettings().absUrl;
    app.addHook('onRequest', (_request, _reply, done) => {
      requestConfiguration.run(configuration.snapshot(), done);
    });
  }
  const mediaDir = config.mediaDir || '/media/audiobooks';
  const media = standalone ? new LocalMedia(mediaDir, db) : undefined;
  const data = standalone ? new ListenerData(db) : undefined;
  if (media) app.decorate('localAccess', new LocalAccess(accounts, media, db));
  const abs = media && data ? localLibrary(media, accounts, data)
    : options.abs ?? new AbsClient(config.absUrl, config.absLibraryId, absSettings);
  if (!allowSource) {
    spokarr.setConnection('', '', '');
  } else if (!options.spokarr) {
    const { spokarrUrl, spokarrAdminUser, spokarrAdminPass } = configuration.snapshot();
    spokarr.setConnection(spokarrUrl, spokarrAdminUser, spokarrAdminPass);
    configuration.subscribe(({ spokarrUrl, spokarrAdminUser, spokarrAdminPass }) => {
      spokarr.setConnection(spokarrUrl, spokarrAdminUser, spokarrAdminPass);
    });
  }
  const alerts = new PushbulletAlerts(() => configuration.snapshot().pushbulletApiKey ?? '', db);
  const orchestrator = new GrabOrchestrator(
    spokarr,
    alerts,
    options.grabPollIntervalMs,
    abs, standalone
  );
  const ebookImports = new EbookImports(
    db, abs, options.ebookCatalogs ?? ebookCatalogsFromEnvironment(),
    new EbookIndexers(db, absSettings, config), alerts, () => config.listenerUrl,
  );
  app.addHook('onClose', async () => {
    configuration.close();
    orchestrator.close();
    await Promise.all([alerts.drain(), ebookImports.close()]);
    db.close();
    ownerAccess.close();
  });
  const preferencesStore = new PreferencesStore(db);
  const queueStore = new QueueStore(db);
  const savedStore = new SavedStore(db);

  const enqueueReleased = () => savedStore.enqueueReleased(queueStore);
  enqueueReleased();
  const releaseTimer = setInterval(() => {
    try { enqueueReleased(); }
    catch (err) { app.log.error({ err }, 'Failed to queue scheduled releases'); }
  }, 60_000);
  releaseTimer.unref();
  app.addHook('onClose', async () => { clearInterval(releaseTimer); });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/version', async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send({ version });
  });

  const requireOwner = makeOwnerGuard(ownerAccess, abs, config);
  registerOwnerRoutes(app, ownerAccess, requireOwner);
  registerOwnerUsers(app, requireOwner, db, absSettings, media ? {
    listeners: () => accounts.list().map(account => ({
      id: account.id, username: account.username, disabled: account.status === 'disabled',
      allowExplicit: account.allowExplicit, canEditExplicit: true, lastSeen: null,
    })),
    books: async () => (await media.getLibraryItems('', 0)).map(item => {
      const metadata = normalizeAbsMetadata(item.media?.metadata);
      return { id: item.id, title: metadata.title, author: metadata.authorName };
    }),
    setAccess: (id, allowed) => accounts.setAllowExplicit(id, allowed),
  } : undefined);
  let library = { path: mediaDir, itemCount: 0, issues: [] as string[] };
  let indexed = false;
  if (media && data) {
    let active: Promise<typeof library> | undefined;
    const scan = () => active ??= media.scan().then(result => {
      indexed = result.items > 0 || !result.errors.length;
      return library = { path: mediaDir, itemCount: result.items, issues: result.errors };
    }).catch(() => {
      indexed = false;
      return library = { ...library, issues: ['Could not scan the audiobook directory. Check the mount and permissions.'] };
    }).finally(() => { active = undefined; });
    void scan();
    const timer = setInterval(scan, 5 * 60_000).unref();
    app.addHook('onClose', async () => { clearInterval(timer); await active; });
    app.get('/api/owner/library', { preHandler: requireOwner }, async () => active ?? library);
    app.post('/api/owner/library/scan', { preHandler: requireOwner }, scan);
    registerStats(app, config, data);
  }
  app.get('/api/status', async (_request, reply) => {
    const { connections } = configuration.view();
    reply.header('Cache-Control', 'no-store');
    return { mode, ...(app.sessionRollout ? { rollout: true } : {}), libraryReady: standalone ? indexed : connections.audiobookshelf?.status === 'connected',
      spokarr: allowSource && connections.spokarr?.status === 'connected' };
  });
  registerOwnerEbookRoutes(app, ebookImports, requireOwner);
  registerOwnerConfigurationRoutes(app, configuration, requireOwner, standalone, allowSource);
  if (!standalone) {
    const rollout = new SessionRollout(db, () => ({
      absUrl: absSettings().absUrl, absLibraryId: absSettings().absLibraryId,
    }), config.sessionSecret);
    if (rollout.enabled) {
      app.decorate('sessionRollout', rollout);
      app.get('/api/owner/rollout', { preHandler: requireOwner }, async () => rollout.report());
    }
  }
  registerAuthRoutes(app, abs, config, accounts, standalone,
    standalone ? sessionExchange(db, config.sessionSecret, config.legacyAbsSessionServer) : undefined);
  registerAccountRoutes(app, accounts, requireOwner, standalone);
  registerLibraryRoutes(app, abs, spokarr, config, () => {
    const { spokarrUrl, spokarrAdminUser, spokarrAdminPass } = configuration.snapshot();
    return allowSource && Boolean(options.spokarr || (spokarrUrl && spokarrAdminUser && spokarrAdminPass));
  });
  registerBrowseRoutes(app, abs, spokarr, config);
  registerEbookRoutes(app, config, ebookImports, savedStore, media);
  registerJobRoutes(app, orchestrator, config, savedStore, ebookImports);
  const reconcileProgress = makePlaybackProgressReconciler(abs, db);
  const resumeReading = registerReadingProgress(app, config, db, abs, reconcileProgress, media);
  registerPlayerRoutes(app, abs, config, savedStore, reconcileProgress, resumeReading);
  registerPreferencesRoutes(app, preferencesStore, config);
  registerProgressRoutes(app, abs, config, reconcileProgress);
  registerQueueRoutes(app, queueStore, config);
  registerSavedRoutes(app, savedStore, config, orchestrator);
  registerSyncRoutes(
    app,
    { preferencesStore, queueStore, savedStore },
    config,
    orchestrator
  );
  registerBookmarkRoutes(app, abs, config);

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
