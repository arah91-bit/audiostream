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
import { parseAudioProcessingPreferences } from '../lib/audio-processing-preferences.js';
import { parseAutoRewindPreferences } from '../lib/auto-rewind-preferences.js';
import { parseSleepTimerPreferences } from '../lib/sleep-timer-preferences.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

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
    async (request): Promise<SyncReconcileResponse> => {
      const userId = request.session!.user.id;
      const body = request.body ?? {};

      // 1. Preferences: latest-timestamp-wins
      let preferences = stores.preferencesStore.get(userId);
      if (
        body.preferences &&
        typeof body.preferences.updatedAt === 'number' &&
        body.preferences.updatedAt > preferences.updatedAt
      ) {
        preferences = stores.preferencesStore.upsert(
          userId,
          {
            theme: body.preferences.theme,
            defaultSpeed: body.preferences.defaultSpeed,
            skipForwardSeconds: body.preferences.skipForwardSeconds,
            skipBackSeconds: body.preferences.skipBackSeconds,
            sleepTimer: parseSleepTimerPreferences(body.preferences.sleepTimer),
            audioProcessing: parseAudioProcessingPreferences(body.preferences.audioProcessing),
            autoRewind: parseAutoRewindPreferences(body.preferences.autoRewind),
            autoFinishNearEnd:
              typeof body.preferences.autoFinishNearEnd === 'boolean'
                ? body.preferences.autoFinishNearEnd
                : undefined,
            autoDownloadNextOnWifi:
              typeof body.preferences.autoDownloadNextOnWifi === 'boolean'
                ? body.preferences.autoDownloadNextOnWifi
                : undefined,
            autoRemoveFinishedDownload:
              typeof body.preferences.autoRemoveFinishedDownload === 'boolean'
                ? body.preferences.autoRemoveFinishedDownload
                : undefined,
          },
          body.preferences.updatedAt
        );
      }

      // 2. Play Queue: latest-timestamp-wins
      let queue = stores.queueStore.getState(userId);
      if (
        body.queue &&
        Array.isArray(body.queue.items) &&
        typeof body.queue.updatedAt === 'number' &&
        body.queue.updatedAt > queue.updatedAt
      ) {
        queue = stores.queueStore.replace(
          userId,
          body.queue.items,
          Boolean(body.queue.overridden),
          body.queue.updatedAt
        );
      }

      // 3. Saved: per-item latest-timestamp-wins (upserts + offline deletions)
      if (body.saved) {
        for (const incoming of body.saved.items ?? []) {
          if (!incoming?.id || !incoming.book) continue;
          const existing = stores.savedStore.get(userId, incoming.id);
          if (!existing || incoming.updatedAt > existing.updatedAt) {
            stores.savedStore.reconcileUpsert(userId, incoming);
          }
        }

        for (const del of body.saved.deleted ?? []) {
          if (!del?.bookId || typeof del.deletedAt !== 'number') continue;
          const existing = stores.savedStore.get(userId, del.bookId);
          if (existing && del.deletedAt > existing.updatedAt) {
            stores.savedStore.unbookmark(userId, del.bookId, del.deletedAt);
          }
        }
      }

      const rawSaved = stores.savedStore.list(userId);
      const saved = orchestrator
        ? await orchestrator.reconcileSavedItems(
            rawSaved,
            (book, job) => stores.savedStore.upsertGrab(userId, book, job),
            userId,
            request.session!.absToken
          )
        : rawSaved;

      return {
        preferences,
        queue,
        saved,
        syncedAt: Date.now(),
      };
    }
  );
}
