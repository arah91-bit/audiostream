import {
  shouldPullServer,
  type BookSpeedSyncEntry,
  type ItemProgressUpdate,
  type PlayQueueState,
  type SavedBook,
  type SavedSyncDeletion,
  type SyncReconcileResponse,
  type UserPreferences,
} from '@audiostream/shared';
import { api, ApiError } from '../api';
import { logDiagnostic } from '../diagnostics';
import {
  readOfflineMutations,
  rememberBookNotes,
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
type ItemMutation = Extract<
  OfflineMutation,
  { type: 'playback_progress' | 'mark_finished' | 'reset_progress' }
>;
type BookNoteMutation = Extract<OfflineMutation, { type: 'book_note' }>;
type BookSpeedMutation = Extract<OfflineMutation, { type: 'book_speed' }>;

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

function isItemMutation(mutation: OfflineMutation): mutation is ItemMutation {
  return (
    mutation.type === 'playback_progress' ||
    mutation.type === 'mark_finished' ||
    mutation.type === 'reset_progress'
  );
}

function latestItemMutation(mutations: OfflineMutation[], itemId: string): ItemMutation | undefined {
  return mutations.reduce<ItemMutation | undefined>((latest, mutation) =>
    isItemMutation(mutation) && mutation.libraryItemId === itemId &&
      (!latest || mutation.timestamp >= latest.timestamp) ? mutation : latest, undefined);
}

async function reconcileOfflineSync({
  userId, preferences, queue, saved, signal,
}: FlushSyncParams): Promise<SyncReconcileResponse> {
  const mutations = readOfflineMutations(userId);
  logDiagnostic({
    category: 'sync',
    level: 'info',
    message: 'Starting sync reconciliation',
    detail: `${mutations.length} queued mutations`,
  });
  const deleted: SavedSyncDeletion[] = [];
  const bookSpeedMutations: BookSpeedMutation[] = [];
  const bookNoteMutations: BookNoteMutation[] = [];
  const byItem = new Map<string, ItemMutation[]>();
  for (const mutation of mutations) {
    if (mutation.type === 'book_speed') {
      bookSpeedMutations.push(mutation);
    } else if (mutation.type === 'book_note') {
      bookNoteMutations.push(mutation);
    } else if (isItemMutation(mutation)) {
      const itemMutations = byItem.get(mutation.libraryItemId) ?? [];
      itemMutations.push(mutation);
      byItem.set(mutation.libraryItemId, itemMutations);
    } else if (mutation.type === 'unsave_book') {
      deleted.push({ bookId: mutation.bookId, deletedAt: mutation.timestamp });
    }
  }

  const acknowledged = new Set<OfflineMutation>();
  const sentListeningTime = new Set<PlaybackMutation>();
  const successfulWrites = new Map<PlaybackMutation, PlaybackMutation['previousWrite']>();
  const direct: PlaybackMutation[] = [];

  function acknowledgeProgress(mutation: PlaybackMutation) {
    rememberDownloadedPosition(userId, mutation.libraryItemId, {
      currentTime: mutation.isFinished ? 0 : mutation.currentTime,
      lastUpdate: Math.max(mutation.timestamp, Date.now()),
    });
    successfulWrites.set(mutation, {
      currentTime: mutation.currentTime,
      isFinished: mutation.isFinished === true,
    });
    acknowledged.add(mutation);
  }

  for (const itemMutations of byItem.values()) {
    itemMutations.sort((left, right) => left.timestamp - right.timestamp);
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

      if (!isLatest(latest)) continue;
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
      if (!isLatest(latest)) continue;
      const ownPreviousWrite = remote && latest.previousWrite &&
        remote.isFinished === latest.previousWrite.isFinished &&
        Math.abs(remote.currentTime - latest.previousWrite.currentTime) < 0.01 &&
        (remote.lastUpdate === latest.previousWrite.lastUpdate ||
          (latest.previousWrite.lastUpdate === undefined && latest.currentTime > remote.currentTime));
      if (!ownPreviousWrite && shouldPullServer(
        { currentTime: latest.currentTime, lastUpdate: latest.timestamp }, remote
      )) {
        logDiagnostic({
          category: 'sync',
          level: 'warn',
          message: 'Resolved progress conflict from server',
          detail: latest.libraryItemId,
        });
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

  function isLatest(mutation: ItemMutation) {
    const current = latestItemMutation(readOfflineMutations(userId), mutation.libraryItemId);
    return current !== undefined && sameMutation(current, mutation);
  }

  for (let start = 0; start < direct.length; start += 50) {
    signal?.throwIfAborted();
    const group = direct.slice(start, start + 50).filter(isLatest);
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
      if (!isLatest(mutation)) continue;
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

  // A queued position created during our write can predate ABS's timestamp for that write.
  // Only exempt the server position we can identify from this successful write.
  await Promise.allSettled([...successfulWrites.keys()].filter((mutation) => !isLatest(mutation))
    .map(async (mutation) => {
      signal?.throwIfAborted();
      const { progress } = await api.getItemProgress(mutation.libraryItemId, signal);
      if (progress && progress.lastUpdate >= mutation.timestamp &&
        progress.isFinished === (mutation.isFinished === true) &&
        Math.abs(progress.currentTime - mutation.currentTime) < 0.01) {
        successfulWrites.set(mutation, {
          currentTime: progress.currentTime, lastUpdate: progress.lastUpdate, isFinished: progress.isFinished,
        });
      } else {
        successfulWrites.set(mutation, undefined);
      }
    }));

  function removeAcknowledged() {
    const accepted = [...acknowledged];
    const remaining = readOfflineMutations(userId).flatMap<OfflineMutation>((entry) => {
      if (accepted.some((mutation) => sameMutation(entry, mutation))) return [];
      if (entry.type !== 'playback_progress') return [entry];
      const sent = [...sentListeningTime].find((mutation) =>
        mutation.libraryItemId === entry.libraryItemId && mutation.sessionId === entry.sessionId
      );
      const write = [...successfulWrites].find(([mutation]) => mutation.libraryItemId === entry.libraryItemId);
      return [{
        ...entry,
        timeListened: sent ? Math.max(0, entry.timeListened - sent.timeListened) : entry.timeListened,
        previousWrite: write?.[1] ?? entry.previousWrite,
      }];
    });
    writeOfflineMutations(userId, remaining);
    sentListeningTime.clear();
    successfulWrites.clear();
  }

  removeAcknowledged();
  signal?.throwIfAborted();
  const bookSpeedEntries: BookSpeedSyncEntry[] = bookSpeedMutations.map((entry) => ({
    libraryItemId: entry.libraryItemId,
    speed: entry.speed,
    updatedAt: entry.timestamp,
  }));
  const reconciled = await api.sync({
    preferences,
    queue,
    saved: { items: saved, ...(deleted.length > 0 ? { deleted } : {}) },
    ...(bookSpeedEntries.length > 0 ? { bookSpeeds: bookSpeedEntries } : {}),
    ...(bookNoteMutations.length > 0 ? {
      bookNotes: bookNoteMutations.map(({ bookId, text, timestamp }) => ({
        bookId, text, updatedAt: timestamp,
      })),
    } : {}),
  });
  signal?.throwIfAborted();

  for (const mutation of mutations) {
    if (mutation.type === 'book_note') {
      if (reconciled.bookNotes?.some(({ bookId }) => bookId === mutation.bookId)) {
        acknowledged.add(mutation);
      }
    } else if (!('libraryItemId' in mutation) || mutation.type === 'book_speed') {
      acknowledged.add(mutation);
    }
  }
  removeAcknowledged();
  if (reconciled.bookNotes?.length) rememberBookNotes(userId, reconciled.bookNotes);
  writeOfflineSnapshot(userId, {
    preferences: reconciled.preferences,
    queue: reconciled.queue,
    saved: reconciled.saved,
    ...(reconciled.bookSpeeds ? { bookSpeeds: reconciled.bookSpeeds } : {}),
  });
  logDiagnostic({
    category: 'sync',
    level: 'info',
    message: 'Sync reconciliation complete',
    detail: `${acknowledged.size} mutations acknowledged`,
  });
  return reconciled;
}
