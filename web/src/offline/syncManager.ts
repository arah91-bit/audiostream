import {
  shouldPullServer,
  type ItemProgressUpdate,
  type PlayQueueState,
  type SavedBook,
  type SavedSyncDeletion,
  type SyncReconcileResponse,
  type UserPreferences,
} from '@audiostream/shared';
import { api, ApiError } from '../api';
import {
  readOfflineMutations,
  rememberDownloadedPosition,
  writeOfflineMutations,
  writeOfflineSnapshot,
  type OfflineMutation,
} from './offlineStore';

export interface FlushSyncParams {
  userId: string;
  preferences: UserPreferences;
  queue: PlayQueueState;
  saved: SavedBook[];
  signal?: AbortSignal;
}

type PlaybackMutation = Extract<OfflineMutation, { type: 'playback_progress' }>;
type ItemMutation = Extract<OfflineMutation, { libraryItemId: string }>;

const flushes = new Map<string, Promise<SyncReconcileResponse>>();

export function offlineSyncRetryDelay(attempt: number): number {
  return attempt === 0 ? 250 : Math.min(300_000, 5000 * 2 ** (attempt - 1));
}

export function flushOfflineSync(params: FlushSyncParams): Promise<SyncReconcileResponse> {
  const active = flushes.get(params.userId);
  if (active) return active;
  const pending = reconcileOfflineSync(params).finally(() => flushes.delete(params.userId));
  flushes.set(params.userId, pending);
  return pending;
}

function hasAbsSession(mutation: PlaybackMutation): boolean {
  return Boolean(mutation.sessionId && !mutation.sessionId.startsWith('offline-'));
}

function sameMutation(left: OfflineMutation, right: OfflineMutation): boolean {
  return left.id === right.id && JSON.stringify(left) === JSON.stringify(right);
}

async function reconcileOfflineSync({
  userId, preferences, queue, saved, signal,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  const deleted: SavedSyncDeletion[] = [];
  const byItem = new Map<string, ItemMutation[]>();
  for (const mutation of mutations) {
    if ('libraryItemId' in mutation) {
      const itemMutations = byItem.get(mutation.libraryItemId) ?? [];
      itemMutations.push(mutation);
      byItem.set(mutation.libraryItemId, itemMutations);
    } else if (mutation.type === 'unsave_book') {
      deleted.push({ bookId: mutation.bookId, deletedAt: mutation.timestamp });
    }
  }

  const acknowledged = new Set<OfflineMutation>();
  const sentListeningTime = new Set<PlaybackMutation>();
  const direct: PlaybackMutation[] = [];

  function acknowledgeProgress(mutation: PlaybackMutation) {
    rememberDownloadedPosition(userId, mutation.libraryItemId, {
      currentTime: mutation.isFinished ? 0 : mutation.currentTime,
      lastUpdate: mutation.timestamp,
    });
    acknowledged.add(mutation);
  }

  for (const itemMutations of byItem.values()) {
    const latest = itemMutations[itemMutations.length - 1];
    try {
      signal?.throwIfAborted();
      for (const previous of itemMutations.slice(0, -1)) {
        if (previous.type === 'playback_progress' && previous.closeSession && hasAbsSession(previous)) {
          await api.closeSession(previous.sessionId, { preserveProgress: true });
        }
        signal?.throwIfAborted();
        acknowledged.add(previous);
      }

      if (latest.type === 'mark_finished' || latest.type === 'reset_progress') {
        await (latest.type === 'mark_finished'
          ? api.markFinished(latest.libraryItemId)
          : api.resetProgress(latest.libraryItemId));
        signal?.throwIfAborted();
        rememberDownloadedPosition(userId, latest.libraryItemId, {
          currentTime: 0,
          lastUpdate: latest.timestamp,
        });
        acknowledged.add(latest);
        continue;
      }

      const { progress: remote } = await api.getItemProgress(latest.libraryItemId, signal);
      signal?.throwIfAborted();
      if (!readOfflineMutations(userId).some((mutation) => sameMutation(mutation, latest))) continue;
      if (shouldPullServer({ currentTime: latest.currentTime, lastUpdate: latest.timestamp }, remote)) {
        if (latest.closeSession && hasAbsSession(latest)) {
          await api.closeSession(latest.sessionId, { preserveProgress: true });
        }
        signal?.throwIfAborted();
        if (remote) {
          rememberDownloadedPosition(userId, latest.libraryItemId, {
            currentTime: remote.isFinished ? 0 : remote.currentTime,
            lastUpdate: remote.lastUpdate,
          });
        }
        acknowledged.add(latest);
      } else if (hasAbsSession(latest)) {
        const finishedLibraryItemId = latest.isFinished ? latest.libraryItemId : undefined;
        try {
          if (latest.closeSession) {
            await api.closeSession(latest.sessionId, {
              currentTime: latest.currentTime,
              timeListened: latest.timeListened,
              duration: latest.duration,
              finishedLibraryItemId,
            });
          } else {
            await api.syncSession(
              latest.sessionId, latest.currentTime, latest.timeListened, latest.duration, false, finishedLibraryItemId
            );
          }
          sentListeningTime.add(latest);
          acknowledgeProgress(latest);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            direct.push(latest);
          }
        }
      } else {
        direct.push(latest);
      }
    } catch {
      // Keep the mutation queued if we could not read or safely update progress.
    }
  }

  const current = readOfflineMutations(userId);
  const candidates = direct.filter((entry) => current.some((mutation) => sameMutation(entry, mutation)));
  for (let start = 0; start < candidates.length; start += 50) {
    signal?.throwIfAborted();
    const group = candidates.slice(start, start + 50);
    if (group.length > 1) {
      const updates = group.map(({ libraryItemId, currentTime, duration, isFinished }): ItemProgressUpdate => ({
        libraryItemId, currentTime, duration, isFinished: isFinished === true,
      }));
      try {
        const { updatedItemIds } = await api.syncItemProgressBatch(updates, signal);
        for (const mutation of group) {
          if (updatedItemIds.includes(mutation.libraryItemId)) acknowledgeProgress(mutation);
        }
        continue;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 501) continue;
      }
    }
    for (const mutation of group) {
      signal?.throwIfAborted();
      try {
        await api.syncItemProgress(
          mutation.libraryItemId, mutation.currentTime, mutation.duration, mutation.isFinished
        );
        acknowledgeProgress(mutation);
      } catch {
        // A later attempt will compare progress again before writing.
      }
    }
  }

  function removeAcknowledged() {
    const accepted = [...acknowledged];
    const remaining = readOfflineMutations(userId).flatMap<OfflineMutation>((entry) => {
      if (accepted.some((mutation) => sameMutation(entry, mutation))) return [];
      if (entry.type !== 'playback_progress') return [entry];
      const sent = [...sentListeningTime].find((mutation) =>
        mutation.libraryItemId === entry.libraryItemId && mutation.sessionId === entry.sessionId
      );
      return [sent ? { ...entry, timeListened: Math.max(0, entry.timeListened - sent.timeListened) } : entry];
    });
    writeOfflineMutations(userId, remaining);
    sentListeningTime.clear();
  }

  removeAcknowledged();
  signal?.throwIfAborted();
  const reconciled = await api.sync({
    preferences,
    queue,
    saved: { items: saved, ...(deleted.length > 0 ? { deleted } : {}) },
  });
  signal?.throwIfAborted();

  for (const mutation of mutations) {
    if (!('libraryItemId' in mutation)) acknowledged.add(mutation);
  }
  removeAcknowledged();
  writeOfflineSnapshot(userId, {
    preferences: reconciled.preferences,
    queue: reconciled.queue,
    saved: reconciled.saved,
  });
  return reconciled;
}
