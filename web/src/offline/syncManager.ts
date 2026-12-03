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
  clearOfflineMutations,
  readOfflineMutations,
  writeOfflineMutations,
  writeOfflineSnapshot,
  type OfflineMutation,
} from './offlineStore';

export interface FlushSyncParams {
  userId: string;
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
}

export async function flushOfflineSync({
  userId,
  preferences,
  queue,
  saved,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  const remaining: OfflineMutation[] = [];
  const deleted: SavedSyncDeletion[] = [];
  const dismissedGrabs: SavedGrabDismissal[] = [];

  for (const mutation of mutations) {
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
      } catch {
        // Fallback to direct item progress sync if session expired
        try {
          await api.syncItemProgress(
            mutation.libraryItemId,
            mutation.currentTime,
            mutation.duration
          );
        } catch {
          remaining.push(mutation);
        }
      }
    } else if (mutation.type === 'mark_finished') {
      try {
        await api.markFinished(mutation.libraryItemId);
      } catch {
        remaining.push(mutation);
      }
    } else if (mutation.type === 'reset_progress') {
      try {
        await api.resetProgress(mutation.libraryItemId);
      } catch {
        remaining.push(mutation);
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

  const reconciled = await api.sync({
    preferences,
    queue,
    saved: {
      items: saved,
      ...(deleted.length > 0 ? { deleted } : {}),
      ...(dismissedGrabs.length > 0 ? { dismissedGrabs } : {}),
    },
  });

  if (remaining.length === 0) {
    clearOfflineMutations(userId);
  } else {
    writeOfflineMutations(userId, remaining);
  }

  writeOfflineSnapshot(userId, {
    preferences: reconciled.preferences,
    queue: reconciled.queue,
    saved: reconciled.saved,
  });

  return reconciled;
}
