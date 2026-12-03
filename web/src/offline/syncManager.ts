import type {
  PlayQueueState,
  SavedBook,
  SavedGrabDismissal,
  SavedSyncDeletion,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { api, type PlaybackProgressResponse } from '../api';
import {
  readOfflineMutations,
  readOfflineSnapshot,
  writeOfflineMutations,
  writeOfflineSnapshot,
} from './offlineStore';

export interface FlushSyncParams {
  userId: string;
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
  applyPosition?: (itemId: string, currentTime: number) => void;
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
  applyPosition,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  const acknowledged = new Set<string>();
  const deleted: SavedSyncDeletion[] = [];
  const dismissedGrabs: SavedGrabDismissal[] = [];

  for (const mutation of mutations) {
    const version = JSON.stringify(mutation);
    if ('libraryItemId' in mutation) {
      const { libraryItemId: item, timestamp } = mutation;
      try {
        let result: PlaybackProgressResponse;
        if (mutation.type === 'playback_progress') {
          result = await api.syncItemProgress(item, mutation.currentTime, mutation.duration, timestamp, userId);
        } else if (mutation.type === 'mark_finished') {
          result = await api.markFinished(item, timestamp, userId);
        } else {
          result = await api.resetProgress(item, timestamp, userId);
        }
        if (result.position && result.changedAt !== undefined) {
          const { currentTime, lastUpdate } = result.position;
          await writeOfflineSnapshot(userId, {
            playbackPositions: {
              ...readOfflineSnapshot(userId).playbackPositions,
              [item]: { currentTime, lastUpdate, changedAt: result.changedAt },
            },
          });
          const newerPending = readOfflineMutations(userId).some((queued) =>
            'libraryItemId' in queued && queued.libraryItemId === item &&
            JSON.stringify(queued) !== version && queued.timestamp >= timestamp
          );
          if (!newerPending && result.applied === false) applyPosition?.(item, currentTime);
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
