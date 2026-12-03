import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { AbsClient } from './clients/abs.js';
import { SpokarrClient } from './clients/spokarr.js';
import { loadConfig, type AppConfig } from './config.js';
import { BookSettingsStore } from './db/book-settings-store.js';
import { NotesStore } from './db/notes-store.js';
import { PreferencesStore } from './db/preferences-store.js';
import { QueueStore } from './db/queue-store.js';
import { RatingsStore } from './db/ratings-store.js';
import { SavedStore } from './db/saved-store.js';
import { SeriesNotesStore } from './db/series-notes-store.js';
import { openDatabase } from './db/sqlite.js';
import { registerAuthSessionHooks } from './lib/auth-guard.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerBookSettingsRoutes } from './routes/book-settings.js';
import { registerBookmarkRoutes } from './routes/bookmarks.js';
import { registerBrowseRoutes } from './routes/browse.js';
import { registerEventRoutes } from './routes/events.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerLibraryRoutes } from './routes/library.js';
import { registerNotesRoutes } from './routes/notes.js';
import { registerPlayerRoutes } from './routes/player.js';
import { registerPreferencesRoutes } from './routes/preferences.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerQueueRoutes } from './routes/queue.js';
import { registerRatingsRoutes } from './routes/ratings.js';
import { registerSavedRoutes } from './routes/saved.js';
import { registerSeriesNotesRoutes } from './routes/series-notes.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerSyncRoutes } from './routes/sync.js';
import { AbsEvents } from './services/abs-events.js';
import { GrabOrchestrator } from './services/orchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BuildAppOptions {
  config?: AppConfig;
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
  const config = options.config ?? loadConfig();
  const db = options.db ?? openDatabase(config.dbPath);
  const app = Fastify({ logger: options.logger ?? false });

  app.addHook('onClose', async () => {
    db.close();
  });

  await app.register(cookie);
  registerAuthSessionHooks(app, config);

  const abs = options.abs ?? new AbsClient(config.absUrl, config.absLibraryId);
  const spokarr =
    options.spokarr ??
    new SpokarrClient(
      config.spokarrUrl,
      config.spokarrAdminUser,
      config.spokarrAdminPass
    );
  const orchestrator = new GrabOrchestrator(
    spokarr,
    config.pushbulletApiKey,
    options.grabPollIntervalMs,
    abs
  );
  const bookSettingsStore = new BookSettingsStore(db);
  const notesStore = new NotesStore(db);
  const preferencesStore = new PreferencesStore(db);
  const queueStore = new QueueStore(db);
  const ratingsStore = new RatingsStore(db);
  const savedStore = new SavedStore(db);
  const seriesNotesStore = new SeriesNotesStore(db);

  app.get('/api/health', async () => ({ ok: true }));

  const absEvents = new AbsEvents(config.absUrl, config.absLibraryId, (userId, token) => {
    orchestrator.libraryChanged(userId, token);
  });
  app.addHook('preClose', async () => orchestrator.close());
  registerAuthRoutes(app, abs, config, absEvents);
  registerEventRoutes(app, abs, config, absEvents);
  registerLibraryRoutes(app, abs, spokarr, config, savedStore);
  registerBrowseRoutes(app, abs, spokarr, config);
  registerJobRoutes(app, orchestrator, config, { savedStore, abs, spokarr });
  registerPlayerRoutes(app, abs, config, savedStore);
  registerBookSettingsRoutes(app, bookSettingsStore, config);
  registerPreferencesRoutes(app, preferencesStore, config);
  registerProgressRoutes(app, abs, config);
  registerQueueRoutes(app, queueStore, config);
  registerRatingsRoutes(app, ratingsStore, config);
  registerSavedRoutes(app, savedStore, config, orchestrator);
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
    orchestrator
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
