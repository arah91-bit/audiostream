import { visibleBook, visibleQueue } from '../standalone/access.js';
import type { FastifyInstance } from 'fastify';
import type {
  SyncReconcileRequest,
  SyncReconcileResponse,
} from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { PreferencesStore } from '../db/preferences-store.js';
import type { QueueStore } from '../db/queue-store.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { isValidCatalogBook, isValidEdition } from '../lib/validation.js';
import { parsePreferencesPatch } from './preferences.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

// Validate the entire snapshot before replacing the queue or committing a
// preference. These collections are written independently.
function validSnapshot({ preferences, queue, saved }: SyncReconcileRequest): boolean {
  const timestamp = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const id = (s: string) => typeof s === 'string' && s.trim().length > 0;
  if (preferences !== undefined && (!preferences || !timestamp(preferences.updatedAt) ||
      !parsePreferencesPatch(preferences).patch)) return false;
  if (queue !== undefined && (!queue || !timestamp(queue.updatedAt) || !Array.isArray(queue.items) ||
      !queue.items.every(row => row && isValidCatalogBook(row.book) &&
        (row.edition == null || isValidEdition(row.edition)) && timestamp(row.addedAt)))) return false;
  if (saved === undefined) return true;
  return !!saved && Array.isArray(saved.items) && saved.items.every(item =>
      item && isValidCatalogBook(item.book) && item.id === item.book.id && typeof item.isBookmarked === 'boolean' &&
      timestamp(item.savedAt) && timestamp(item.updatedAt) &&
      (item.unstartedGrab == null || (id(item.unstartedGrab.id) && Array.isArray(item.unstartedGrab.asins) &&
        item.unstartedGrab.asins.every(id) && (item.unstartedGrab.libraryItemId == null || id(item.unstartedGrab.libraryItemId)))) &&
      (item.bookmarkUpdatedAt === undefined || timestamp(item.bookmarkUpdatedAt))) &&
    (saved.deleted === undefined || (Array.isArray(saved.deleted) &&
      saved.deleted.every(entry => entry && id(entry.bookId) && timestamp(entry.deletedAt)))) &&
    (saved.dismissedGrabs === undefined || (Array.isArray(saved.dismissedGrabs) &&
      saved.dismissedGrabs.every(entry => entry && id(entry.bookId) && id(entry.jobId))));
}

/**
 * Registers the latest-timestamp-wins sync reconciliation endpoint for
 * Saved, Play Queue, and user preferences.
 */
export function registerSyncRoutes(
  app: FastifyInstance,
  stores: {
    preferencesStore: PreferencesStore;
    queueStore: QueueStore;
    savedStore: SavedStore;
  },
  config: AppConfig,
  orchestrator?: GrabOrchestrator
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
          {
            theme: body.preferences.theme,
            defaultSpeed: body.preferences.defaultSpeed,
            skipForwardSeconds: body.preferences.skipForwardSeconds,
            skipBackSeconds: body.preferences.skipBackSeconds,
          },
          body.preferences.updatedAt
        );
      }

      // 2. Play Queue: latest-timestamp-wins
      let queue = stores.queueStore.getState(userId);
      if (body.queue && body.queue.updatedAt > queue.updatedAt) {
        queue = stores.queueStore.replace(
          userId,
          body.queue.items.filter(row => row && visibleBook(request, row)),
          Boolean(body.queue.overridden),
          body.queue.updatedAt
        );
      }

      // 3. Saved: per-item latest-timestamp-wins (upserts + offline deletions)
      if (body.saved) {
        for (const incoming of body.saved.items) {
          if (!visibleBook(request, incoming)) continue;
          stores.savedStore.reconcileUpsert(userId, incoming);
        }

        for (const del of body.saved.deleted ?? []) {
          stores.savedStore.unbookmark(userId, del.bookId, del.deletedAt);
        }

        for (const dismissal of body.saved.dismissedGrabs ?? []) {
          stores.savedStore.dismissGrab(userId, dismissal.bookId, dismissal.jobId);
        }
      }

      if (orchestrator && !request.visibleItems) {
        await orchestrator.reconcileSavedItems(
          stores.savedStore.list(userId),
          (book, job) => stores.savedStore.updateGrab(userId, book, job),
          request.session!.absToken
        );
      }

      return {
        preferences,
        queue: visibleQueue(request, queue),
        saved: stores.savedStore.list(userId).filter(row => visibleBook(request, row)),
        syncedAt: Date.now(),
      };
    }
  );
}
