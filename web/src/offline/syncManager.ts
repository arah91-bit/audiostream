import { uploadReading } from './readingSync';
import type {
  PlayQueueState,
  BookNoteSyncEntry,
  BookSpeedSyncEntry,
  SavedBook,
  SavedGrabDismissal,
  SavedSyncDeletion,
  SyncReconcileResponse,
  UserPreferences,
} from '@audiostream/shared';
import { api, ApiError, type PlaybackProgressResponse } from '../api';
import {
  type OfflineMutation,
  rememberBookNotes,
  readOfflineMutations,
  readOfflineSnapshot,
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

async function uploadPlaybackProgress(
  userId: string,
  mutation: Extract<ReturnType<typeof readOfflineMutations>[number], { type: 'playback_progress' }>
) {
  const { libraryItemId, sessionId, currentTime, timeListened, duration, timestamp } = mutation;
  if (sessionId && !sessionId.startsWith('offline-')) {
    try {
      return await api.syncSession(sessionId, currentTime, timeListened, duration, {
        libraryItemId, changedAt: timestamp, listenerId: userId,
        ...(mutation.isFinished && { finishedLibraryItemId: libraryItemId }),
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 409)) throw err;
      // Audiobookshelf may have closed this playback session in the meantime.
    }
  }
  if (mutation.isFinished) return api.markFinished(libraryItemId, timestamp, userId);
  return api.syncItemProgress(libraryItemId, currentTime, duration, timestamp, userId);
}

// The snapshot can lag a queued change, and another edit can arrive while
// the server is reconciling. Apply only changes newer than the given state.
function applyPendingEdits(
  { preferences, queue, saved }: Pick<FlushSyncParams, 'preferences' | 'queue' | 'saved'>,
  changes: OfflineMutation[],
) {
  for (const change of changes) {
    const updatedAt = change.timestamp;
    if (change.type === 'queue_replace' && updatedAt >= queue.updatedAt) {
      queue = { items: change.items, overridden: change.overridden, updatedAt };
    } else if (change.type === 'preferences' && updatedAt >= preferences.updatedAt) {
      preferences = { ...preferences, ...change.patch, updatedAt };
    } else if (change.type === 'pin_book') {
      saved = saved.map(item => item.id === change.bookId && item.updatedAt <= updatedAt
        ? { ...item, isPinned: change.pinned, pinnedAt: change.pinned ? updatedAt : null, updatedAt }
        : item);
    } else if (change.type === 'save_book' || change.type === 'unsave_book') {
      const id = change.type === 'save_book' ? change.book.id : change.bookId;
      const item = saved.find(entry => entry.id === id);
      if (item && (item.bookmarkUpdatedAt ?? item.updatedAt) > updatedAt) continue;
      const others = saved.filter(entry => entry.id !== id);
      if (change.type === 'save_book') {
        saved = [{
          savedAt: updatedAt, unstartedGrab: null, ...item, id, book: change.book,
          isBookmarked: true, bookmarkUpdatedAt: updatedAt, updatedAt: Math.max(item?.updatedAt ?? 0, updatedAt),
        }, ...others];
      } else {
        saved = item?.unstartedGrab
          ? [{ ...item, isBookmarked: false, bookmarkUpdatedAt: updatedAt, updatedAt: Math.max(item.updatedAt, updatedAt) }, ...others]
          : others;
      }
    }
  }
  return { preferences, queue, saved };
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
  const bookSpeeds: BookSpeedSyncEntry[] = [];
  const bookNotes: BookNoteSyncEntry[] = [];

  for (const mutation of mutations) {
    const version = JSON.stringify(mutation);
    if (mutation.type === 'reading_progress') {
      await uploadReading(userId, mutation);
    } else if (mutation.type === 'book_speed') {
      bookSpeeds.push({ libraryItemId: mutation.libraryItemId, speed: mutation.speed, updatedAt: mutation.timestamp });
    } else if (mutation.type === 'book_note') {
      bookNotes.push({ bookId: mutation.bookId, text: mutation.text, updatedAt: mutation.timestamp });
    } else if ('libraryItemId' in mutation) {
      const { libraryItemId: item, timestamp } = mutation;
      try {
        let result: PlaybackProgressResponse;
        if (mutation.type === 'playback_progress') {
          result = await uploadPlaybackProgress(userId, mutation);
        } else if (mutation.type === 'playback_close') {
          const { checkpoint, sessionId } = mutation;
          result = await api.closeSession(sessionId, userId, checkpoint && {
            currentTime: checkpoint.currentTime, timeListened: checkpoint.timeListened,
            duration: checkpoint.duration, libraryItemId: item, changedAt: timestamp,
            ...(checkpoint.isFinished && { finishedLibraryItemId: item }),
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
            'libraryItemId' in queued && queued.type !== 'book_speed' && queued.libraryItemId === item &&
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
  const outgoing = applyPendingEdits({ preferences, queue, saved }, mutations);
  const reconciled = await api.sync({
    preferences: outgoing.preferences,
    ...(bookSpeeds.length ? { bookSpeeds } : {}),
    ...(bookNotes.length ? { bookNotes } : {}),
    queue: outgoing.queue,
    saved: {
      items: outgoing.saved,
      ...(deleted.length > 0 ? { deleted } : {}),
      ...(dismissedGrabs.length > 0 ? { dismissedGrabs } : {}),
    },
  }, userId);

  for (const mutation of mutations) {
    if (mutation.type === 'book_note') {
      if (reconciled.bookNotes?.some(note => note.bookId === mutation.bookId)) acknowledged.add(JSON.stringify(mutation));
    } else if (mutation.type === 'book_speed') {
      if (reconciled.bookSpeeds) acknowledged.add(JSON.stringify(mutation));
    } else if (mutation.type !== 'reading_progress' && !('libraryItemId' in mutation)) {
      acknowledged.add(JSON.stringify(mutation));
    }
  }
  removeAcknowledged();

  const remaining = readOfflineMutations(userId);
  const latest = applyPendingEdits(reconciled, remaining);
  if (reconciled.bookNotes?.length) {
    rememberBookNotes(userId, reconciled.bookNotes.filter(note =>
      !remaining.some(change => change.type === 'book_note' && change.bookId === note.bookId)));
  }
  if (reconciled.bookSpeeds) {
    for (const change of remaining) {
      if (change.type !== 'book_speed') continue;
      if (change.speed === null) delete reconciled.bookSpeeds[change.libraryItemId];
      else reconciled.bookSpeeds[change.libraryItemId] = change.speed;
    }
  }
  // The listener may also have completed an online save in another tab.
  const current = readOfflineSnapshot(userId);
  if (current.queue.updatedAt > latest.queue.updatedAt) latest.queue = current.queue;
  if (current.preferences && current.preferences.updatedAt > latest.preferences.updatedAt) {
    latest.preferences = current.preferences;
  }
  await writeOfflineSnapshot(userId, { ...latest, ...(reconciled.bookSpeeds && { bookSpeeds: reconciled.bookSpeeds }), lastSyncedAt: reconciled.syncedAt });
  return { ...reconciled, ...latest };
}
