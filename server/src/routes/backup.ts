import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import {
  BACKUP_SCHEMA_VERSION,
  validateAudioStreamBackup,
  type AudioStreamBackup,
} from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { NotesStore } from '../db/notes-store.js';
import type { PreferencesStore } from '../db/preferences-store.js';
import type { QueueStore } from '../db/queue-store.js';
import type { RatingsStore } from '../db/ratings-store.js';
import type { SavedStore } from '../db/saved-store.js';
import type { SeriesNotesStore } from '../db/series-notes-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

export interface BackupStores {
  notesStore: NotesStore;
  preferencesStore: PreferencesStore;
  savedStore: SavedStore;
  queueStore: QueueStore;
  ratingsStore: RatingsStore;
  seriesNotesStore: SeriesNotesStore;
}

/**
 * Registers versioned JSON backup export and schema-validated import endpoints.
 */
export function registerBackupRoutes(
  app: FastifyInstance,
  stores: BackupStores,
  config: AppConfig,
  db: DatabaseSync
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/backup', { preHandler: requireAuth }, async (request): Promise<AudioStreamBackup> => {
    const userId = request.session!.user.id;
    return {
      version: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      preferences: stores.preferencesStore.get(userId),
      saved: stores.savedStore.list(userId),
      queue: stores.queueStore.getState(userId),
      ratings: stores.ratingsStore.list(userId),
      notes: stores.seriesNotesStore.listAll(userId),
      bookNotes: stores.notesStore.list(userId),
    };
  });

  app.post('/api/backup/import', { preHandler: requireAuth }, async (request, reply) => {
    const { backup, error } = validateAudioStreamBackup(request.body);
    if (error || !backup) {
      return reply.code(400).send({ error: error ?? 'Invalid backup payload' });
    }

    const userId = request.session!.user.id;
    const importedAt = Date.now();
    db.exec('SAVEPOINT backup_import');
    try {
      const preferences = stores.preferencesStore.replace(userId, backup.preferences);
      const saved = stores.savedStore.replaceAll(userId, backup.saved);
      const ratings = stores.ratingsStore.replaceAll(userId, backup.ratings);
      const notes = stores.seriesNotesStore.replaceAll(userId, backup.notes);
      const bookNotes = backup.bookNotes === undefined
        ? stores.notesStore.list(userId)
        : stores.notesStore.replaceAll(userId, backup.bookNotes, importedAt);

      const queue = stores.queueStore.replace(
        userId,
        backup.queue.items,
        backup.queue.overridden,
        backup.queue.updatedAt
      );
      db.exec('RELEASE SAVEPOINT backup_import');

      return {
        ok: true,
        importedAt,
        preferences,
        saved,
        queue,
        ratings,
        notes,
        bookNotes,
      };
    } catch (err) {
      db.exec('ROLLBACK TO SAVEPOINT backup_import');
      db.exec('RELEASE SAVEPOINT backup_import');
      throw err;
    }
  });
}
