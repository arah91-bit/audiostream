import type {
  PlayQueueState,
  SavedBook,
  SavedGrabDismissal,
  SavedSyncDeletion,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { api } from '../api';
import {
  readOfflineMutations,
  writeOfflineMutations,
  writeOfflineSnapshot,
} from './offlineStore';

export interface FlushSyncParams {
  userId: string;
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
}

const flushes = new Map<string, Promise<SyncReconcileResponse>>();

export function flushOfflineSync(params: FlushSyncParams): Promise<SyncReconcileResponse> {
  const active = flushes.get(params.userId);
  if (active) return active;

  const pending = reconcileOfflineSync(params).finally(() => flushes.delete(params.userId));
  flushes.set(params.userId, pending);
  return pending;
}

async function reconcileOfflineSync({
  userId,
  preferences,
  queue,
  saved,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  const acknowledged = new Set<string>();
  const deleted: SavedSyncDeletion[] = [];
  const dismissedGrabs: SavedGrabDismissal[] = [];

  for (const mutation of mutations) {
    const version = JSON.stringify(mutation);
    if (mutation.type === 'playback_progress') {
      try {
        if (mutation.sessionId && !mutation.sessionId.startsWith('offline-')) {
          await api.syncSession(
            mutation.sessionId,
            mutation.currentTime,
            mutation.timeListened,
            mutation.duration
          );
        } else {
          await api.syncItemProgress(
            mutation.libraryItemId,
            mutation.currentTime,
            mutation.duration
          );
        }
        acknowledged.add(version);
      } catch {
        // Fallback to direct item progress sync if session expired
        try {
          await api.syncItemProgress(
            mutation.libraryItemId,
            mutation.currentTime,
            mutation.duration
          );
          acknowledged.add(version);
        } catch {
          // Retry on the next flush.
        }
      }
    } else if (mutation.type === 'mark_finished') {
      try {
        await api.markFinished(mutation.libraryItemId);
        acknowledged.add(version);
      } catch {
        // Retry on the next flush.
      }
    } else if (mutation.type === 'reset_progress') {
      try {
        await api.resetProgress(mutation.libraryItemId);
        acknowledged.add(version);
      } catch {
        // Retry on the next flush.
      }
    } else if (mutation.type === 'unsave_book') {
      deleted.push({
        bookId: mutation.bookId,
        deletedAt: mutation.timestamp,
      });
    } else if (mutation.type === 'dismiss_grab') {
      dismissedGrabs.push({ bookId: mutation.bookId, jobId: mutation.jobId });
    }
  }

  function removeAcknowledged() {
    if (acknowledged.size === 0) return;

    // A newer queued position can reuse the same mutation ID.
    const remaining = readOfflineMutations(userId).filter(
      (mutation) => !acknowledged.has(JSON.stringify(mutation))
    );
    writeOfflineMutations(userId, remaining);
    acknowledged.clear();
  }

  removeAcknowledged();
  const reconciled = await api.sync({
    preferences,
    queue,
    saved: {
      items: saved,
      ...(deleted.length > 0 ? { deleted } : {}),
      ...(dismissedGrabs.length > 0 ? { dismissedGrabs } : {}),
    },
  });

  for (const mutation of mutations) {
    if (!('libraryItemId' in mutation)) acknowledged.add(JSON.stringify(mutation));
  }
  removeAcknowledged();

  writeOfflineSnapshot(userId, {
    preferences: reconciled.preferences,
    queue: reconciled.queue,
    saved: reconciled.saved,
  });

  return reconciled;
}
