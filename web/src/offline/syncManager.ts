import type {
  PlayQueueState,
  SavedBook,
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

  for (const mutation of mutations) {
    if (mutation.type === 'playback_progress') {
      const finishedLibraryItemId = mutation.isFinished ? mutation.libraryItemId : undefined;
      const syncItem = () => finishedLibraryItemId
        ? api.markFinished(finishedLibraryItemId)
        : api.syncItemProgress(mutation.libraryItemId, mutation.currentTime, mutation.duration);
      try {
        if (mutation.closeSession) {
          await api.closeSession(mutation.sessionId, {
            currentTime: mutation.currentTime,
            timeListened: mutation.timeListened,
            duration: mutation.duration,
            finishedLibraryItemId,
          });
        } else if (mutation.sessionId && !mutation.sessionId.startsWith('offline-')) {
          await api.syncSession(
            mutation.sessionId,
            mutation.currentTime,
            mutation.timeListened,
            mutation.duration,
            false,
            finishedLibraryItemId
          );
        } else {
          await syncItem();
        }
      } catch (err) {
        if (
          mutation.closeSession &&
          !(err instanceof Error && err.message.includes('ABS session close failed (404)'))
        ) {
          remaining.push(mutation);
          continue;
        }
        // Fallback to direct item progress sync if session expired
        try {
          await syncItem();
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
    }
  }

  const reconciled = await api.sync({
    preferences,
    queue,
    saved: {
      items: saved,
      ...(deleted.length > 0 ? { deleted } : {}),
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
