import type { FastifyInstance } from 'fastify';
import type {
  BookSpeedSyncEntry,
  SyncReconcileRequest,
  SyncReconcileResponse,
} from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import type { BookSettingsStore } from '../db/book-settings-store.js';
import type { PreferencesStore } from '../db/preferences-store.js';
import type { QueueStore } from '../db/queue-store.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { parseAudioProcessingPreferences } from '../lib/audio-processing-preferences.js';
import { parseAutoRewindPreferences } from '../lib/auto-rewind-preferences.js';
import { parsePlayerToolbarActions } from '../lib/player-toolbar-preferences.js';
import { parseSleepTimerPreferences } from '../lib/sleep-timer-preferences.js';
import { parseBookSpeed } from './book-settings.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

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
            playerToolbarActions: parsePlayerToolbarActions(body.preferences.playerToolbarActions),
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
            adjustRemainingTimeForSpeed:
              typeof body.preferences.adjustRemainingTimeForSpeed === 'boolean'
                ? body.preferences.adjustRemainingTimeForSpeed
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

      let bookSpeeds: Record<string, number> | undefined;
      if (stores.bookSettingsStore) {
        const incomingSpeeds: BookSpeedSyncEntry[] = [];
        for (const entry of body.bookSpeeds ?? []) {
          if (
            !entry ||
            typeof entry.libraryItemId !== 'string' ||
            !entry.libraryItemId.trim() ||
            typeof entry.updatedAt !== 'number' ||
            !Number.isFinite(entry.updatedAt)
          ) {
            continue;
          }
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

      return {
        preferences,
        queue,
        saved,
        ...(bookSpeeds !== undefined ? { bookSpeeds } : {}),
        syncedAt: Date.now(),
      };
    }
  );
}
