import { uploadReading } from './readingSync';
import type {
  PlayQueueState,
  SavedBook,
  SavedGrabDismissal,
  SavedSyncDeletion,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { api, ApiError, type PlaybackProgressResponse } from '../api';
import {
  readOfflineMutations,
  writeOfflinePlaybackPosition,
  writeOfflineMutations,
  writeOfflineSnapshot,
} from './offlineStore';

export interface FlushSyncParams {
  userId: string;
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
  applyPosition?: (libraryItemId: string, currentTime: number, rejectedAt: number) => void;
}

const flushes = new Map<string, Promise<SyncReconcileResponse>>();

export function flushOfflineSync(params: FlushSyncParams): Promise<SyncReconcileResponse> {
  const active = flushes.get(params.userId);
  if (active) return active;

  const pending = reconcileOfflineSync(params).finally(() => flushes.delete(params.userId));
  flushes.set(params.userId, pending);
  return pending;
}

async function uploadPlaybackProgress(
  userId: string,
  mutation: Extract<ReturnType<typeof readOfflineMutations>[number], { type: 'playback_progress' }>
) {
  const { libraryItemId, sessionId, currentTime, timeListened, duration, timestamp } = mutation;
  if (sessionId && !sessionId.startsWith('offline-')) {
    try {
      return await api.syncSession(sessionId, currentTime, timeListened, duration, {
        libraryItemId, changedAt: timestamp, listenerId: userId,
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 409)) throw err;
      // Audiobookshelf may have closed this playback session in the meantime.
    }
  }
  return api.syncItemProgress(libraryItemId, currentTime, duration, timestamp, userId);
}

async function reconcileOfflineSync({
  userId,
  preferences,
  queue,
  saved,
  applyPosition,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  const acknowledged = new Set<string>();
  const deleted: SavedSyncDeletion[] = [];
  const dismissedGrabs: SavedGrabDismissal[] = [];

  for (const mutation of mutations) {
    const version = JSON.stringify(mutation);
    if (mutation.type === 'reading_progress') {
      await uploadReading(userId, mutation);
    } else if ('libraryItemId' in mutation) {
      const { libraryItemId: item, timestamp } = mutation;
      try {
        let result: PlaybackProgressResponse;
        if (mutation.type === 'playback_progress') {
          result = await uploadPlaybackProgress(userId, mutation);
        } else if (mutation.type === 'playback_close') {
          const { checkpoint, sessionId } = mutation;
          result = await api.closeSession(sessionId, userId, checkpoint && {
            ...checkpoint, libraryItemId: item, changedAt: timestamp,
          });
        } else if (mutation.type === 'mark_finished') {
          result = await api.markFinished(item, timestamp, userId);
        } else {
          result = await api.resetProgress(item, timestamp, userId);
        }
        if (result.position && result.changedAt !== undefined) {
          const { currentTime, lastUpdate } = result.position;
          await writeOfflinePlaybackPosition(userId, item, {
            currentTime, lastUpdate, changedAt: result.changedAt,
          });
          const newerPending = readOfflineMutations(userId).some((queued) =>
            'libraryItemId' in queued && queued.libraryItemId === item &&
            (queued.type !== 'playback_close' || queued.checkpoint !== undefined) &&
            JSON.stringify(queued) !== version && queued.timestamp >= timestamp
          );
          if (!newerPending && result.applied === false) applyPosition?.(item, currentTime, timestamp);
        }
        acknowledged.add(version);
      } catch {
        // Keep unacknowledged changes for reconnect or sign-in.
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
  }, userId);

  for (const mutation of mutations) {
    if (mutation.type !== 'reading_progress' && !('libraryItemId' in mutation)) acknowledged.add(JSON.stringify(mutation));
  }
  removeAcknowledged();

  writeOfflineSnapshot(userId, {
    preferences: reconciled.preferences,
    queue: reconciled.queue,
    saved: reconciled.saved,
  });

  return reconciled;
}
