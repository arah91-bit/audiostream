import type { SeriesGrabs } from '../services/series-grabs.js';
import type { FastifyInstance } from 'fastify';
import {
  type BookSpeedSyncEntry,
  type SyncReconcileRequest,
  type SyncReconcileResponse,
} from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { BookSettingsStore } from '../db/book-settings-store.js';
import type { NotesStore } from '../db/notes-store.js';
import type { PreferencesStore } from '../db/preferences-store.js';
import type { QueueStore } from '../db/queue-store.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { isValidCatalogBook, isValidEdition } from '../lib/validation.js';
import { parsePreferencesPatch } from './preferences.js';
import type { RecordingRequests } from '../services/recording-requests.js';
import { parseBookSpeed } from './book-settings.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

// Validate the entire snapshot before replacing the queue or committing a
// preference. These collections are written independently.
function validSnapshot({ preferences, queue, saved, bookSpeeds, bookNotes }: SyncReconcileRequest): boolean {
  const timestamp = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const id = (s: string) => typeof s === 'string' && s.trim().length > 0;
  if (preferences !== undefined && (!preferences || !timestamp(preferences.updatedAt) ||
      !parsePreferencesPatch(preferences).patch)) return false;
  if (queue !== undefined && (!queue || !timestamp(queue.updatedAt) || !Array.isArray(queue.items) ||
      !queue.items.every(row => row && isValidCatalogBook(row.book) &&
        (row.edition == null || isValidEdition(row.edition)) && timestamp(row.addedAt)))) return false;
  if (bookSpeeds !== undefined && (!Array.isArray(bookSpeeds) || !bookSpeeds.every(entry =>
      entry && id(entry.libraryItemId) && timestamp(entry.updatedAt) && parseBookSpeed(entry.speed).valid))) return false;
  if (bookNotes !== undefined && (!Array.isArray(bookNotes) || !bookNotes.every(entry =>
      entry && id(entry.bookId) && timestamp(entry.updatedAt) && (typeof entry.text === 'string' || entry.text === null)))) return false;
  if (saved === undefined) return true;
  return !!saved && Array.isArray(saved.items) && saved.items.every(item =>
      item && isValidCatalogBook(item.book) && id(item.id) && typeof item.isBookmarked === 'boolean' &&
      (item.id === item.book.id || (item.unstartedGrab && id(item.unstartedGrab.id) &&
        Array.isArray(item.unstartedGrab.asins) && item.unstartedGrab.asins.every(id))) &&
      timestamp(item.savedAt) && timestamp(item.updatedAt) &&
      (item.isPinned === undefined || typeof item.isPinned === 'boolean') &&
      (item.pinnedAt == null || timestamp(item.pinnedAt)) &&
      (item.bookmarkUpdatedAt === undefined || timestamp(item.bookmarkUpdatedAt))) &&
    (saved.deleted === undefined || (Array.isArray(saved.deleted) &&
      saved.deleted.every(entry => entry && id(entry.bookId) && timestamp(entry.deletedAt)))) &&
    (saved.dismissedGrabs === undefined || (Array.isArray(saved.dismissedGrabs) &&
      saved.dismissedGrabs.every(entry => entry && id(entry.bookId) && id(entry.jobId))));
}

/**
 * Registers the latest-timestamp-wins sync reconciliation endpoint for
 * Saved, Play Queue, user preferences, and per-book settings.
 */
export function registerSyncRoutes(
  app: FastifyInstance,
  stores: {
    preferencesStore: PreferencesStore;
    queueStore: QueueStore;
    savedStore: SavedStore;
    bookSettingsStore?: BookSettingsStore;
    notesStore?: NotesStore;
  },
  config: AppConfig,
  orchestrator: GrabOrchestrator,
  recordingRequests: RecordingRequests,
  seriesGrabs: SeriesGrabs,
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Body: SyncReconcileRequest }>(
    '/api/sync',
    { preHandler: requireAuth },
    async (request, reply): Promise<SyncReconcileResponse | void> => {
      const userId = request.session!.user.id;
      const body = request.body ?? {};
      if (typeof body !== 'object' || Array.isArray(body) || !validSnapshot(body)) {
        reply.code(400).send({ error: 'Invalid sync snapshot' });
        return;
      }

      // 1. Preferences: latest-timestamp-wins
      let preferences = stores.preferencesStore.get(userId);
      if (body.preferences && body.preferences.updatedAt > preferences.updatedAt) {
        preferences = stores.preferencesStore.upsert(
          userId,
          parsePreferencesPatch(body.preferences).patch!,
          body.preferences.updatedAt
        );
      }

      // 2. Play Queue: latest-timestamp-wins
      let queue = stores.queueStore.getState(userId);
      if (body.queue && body.queue.updatedAt > queue.updatedAt) {
        queue = stores.queueStore.replace(
          userId,
          body.queue.items,
          Boolean(body.queue.overridden),
          body.queue.updatedAt
        );
      }

      // 3. Saved: per-item latest-timestamp-wins (upserts + offline deletions)
      if (body.saved) {
        for (const incoming of body.saved.items) {
          // Older clients could replace the nested book when the same GrabJob
          // appeared under a different catalog ID. Keep the original Saved key.
          stores.savedStore.reconcileUpsert(userId, incoming.id === incoming.book.id ? incoming : {
            ...incoming, book: { ...incoming.book, id: incoming.id },
          });
        }

        for (const del of body.saved.deleted ?? []) {
          stores.savedStore.unbookmark(userId, del.bookId, del.deletedAt);
        }

        for (const dismissal of body.saved.dismissedGrabs ?? []) {
          stores.savedStore.dismissGrab(userId, dismissal.bookId, dismissal.jobId);
        }
      }

      let bookSpeeds: Record<string, number> | undefined;
      if (stores.bookSettingsStore) {
        const incomingSpeeds: BookSpeedSyncEntry[] = [];
        for (const entry of body.bookSpeeds ?? []) {
          const parsed = parseBookSpeed(entry.speed);
          if (!parsed.valid) continue;
          incomingSpeeds.push({
            libraryItemId: entry.libraryItemId.trim(),
            speed: parsed.speed,
            updatedAt: entry.updatedAt,
          });
        }
        bookSpeeds =
          incomingSpeeds.length > 0
            ? stores.bookSettingsStore.reconcile(userId, incomingSpeeds)
            : stores.bookSettingsStore.listSpeeds(userId);
      }

      const bookNotes = stores.notesStore && body.bookNotes
        ? stores.notesStore.reconcile(userId, body.bookNotes)
        : undefined;

      seriesGrabs.resume(userId, request.session!.absToken);
      return {
        preferences,
        queue,
        saved: await recordingRequests.refreshSaved(userId, request.session!.absToken, orchestrator),
        ...(bookSpeeds !== undefined ? { bookSpeeds } : {}),
        ...(bookNotes !== undefined ? { bookNotes } : {}),
        syncedAt: Date.now(),
      };
    }
  );
}
