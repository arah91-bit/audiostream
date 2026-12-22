import { fetchForListener, iosListener } from '../androidListener';
import type {
  AuthUser,
  ResumePoint,
  CatalogBook,
  HomeFeed,
  OfflineDownloadRecord,
  PlayQueueItem,
  PlayQueueState,
  SavedBook,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { offlineStorage } from './storageContract';

export type ReadingChange = {
  id: string;
  type: 'reading_progress';
  bookId: string;
  revision: string;
  point: ResumePoint;
  timestamp: number;
};

export type OfflineMutation =
  | ReadingChange
  | {
      id: string;
      type: 'preferences';
      patch: UserPreferencesPatch;
      timestamp: number;
    }
  | {
      id: string;
      type: 'save_book';
      book: CatalogBook;
      timestamp: number;
    }
  | {
      id: string;
      type: 'unsave_book';
      bookId: string;
      timestamp: number;
    }
  | {
      id: string;
      type: 'dismiss_grab';
      bookId: string;
      jobId: string;
      timestamp: number;
    }
  | {
      id: string;
      type: 'queue_replace';
      items: PlayQueueItem[];
      overridden: boolean;
      timestamp: number;
    }
  | {
      id: string;
      type: 'playback_progress';
      libraryItemId: string;
      sessionId: string;
      currentTime: number;
      timeListened: number;
      listening?: { changedAt: number; seconds: number }[];
      duration: number;
      timestamp: number;
    }
  | {
      id: string;
      type: 'mark_finished';
      libraryItemId: string;
      timestamp: number;
    }
  | {
      id: string;
      type: 'reset_progress';
      libraryItemId: string;
      timestamp: number;
    };

export type StoredOfflineDownloadRecord = OfflineDownloadRecord & { mediaCacheVersion?: 2; audioBytes?: number };

export interface OfflineSnapshot {
  lastSyncedAt?: number;
  standalone?: boolean;
  automaticAudioLimit?: number;
  automaticSeriesRequests?: boolean;
  user: AuthUser | null;
  home: HomeFeed | null;
  saved: SavedBook[];
  queue: PlayQueueState;
  preferences: UserPreferences | null;
  downloads: StoredOfflineDownloadRecord[];
  lastPlayedItemId?: string | null;
  readingPositions?: Record<string, ResumePoint>;
  playbackPositions?: Record<string, { currentTime: number; changedAt: number; lastUpdate: number }>;
}

const { IDB_NAME, IDB_STORE, SNAPSHOT_KEY_PREFIX } = offlineStorage;
export const { LAST_USER_KEY } = offlineStorage;
const MUTATIONS_KEY_PREFIX = 'audiostream:offline:mutations:';

function emptySnapshot(): OfflineSnapshot {
  return {
    user: null,
    home: null,
    saved: [],
    queue: { items: [], overridden: false, updatedAt: 0 },
    preferences: null,
    downloads: [],
    lastPlayedItemId: null,
  };
}

function readValue(key: string): string | null {
  return iosListener ? iosListener.readOfflineValue(key) : localStorage.getItem(key);
}

function writeValue(key: string, value: string): void {
  if (iosListener) iosListener.writeOfflineValue(key, value);
  else localStorage.setItem(key, value);
}

function openIdb(): Promise<IDBDatabase | null> {
  if (iosListener || typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      db.close();
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key: string, value: unknown): Promise<boolean> {
  const db = await openIdb();
  if (!db) return false;
  return new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      db.close();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
      tx.objectStore(IDB_STORE).put(value, key);
    } catch {
      resolve(false);
    }
  });
}

export function getLastKnownUser(): AuthUser | null {
  try {
    const raw = readValue(LAST_USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function wasExplicitlySignedOut(): boolean {
  try {
    return readValue(LAST_USER_KEY) === 'null';
  } catch {
    return false;
  }
}

export async function setLastKnownUser(user: AuthUser | null): Promise<void> {
  // A newly signed-in listener renders only after the service worker can see
  // their identity. Sign-out clears the relaunch identity immediately.
  if (user) await idbSet(LAST_USER_KEY, user);
  try {
    if (user) {
      writeValue(LAST_USER_KEY, JSON.stringify(user));
    } else {
      writeValue(LAST_USER_KEY, 'null');
    }
  } catch {
    // Ignore storage errors
  }
  if (!user) await idbSet(LAST_USER_KEY, null);
}

export function readOfflineSnapshot(userId: string): OfflineSnapshot {
  try {
    const raw = readValue(`${SNAPSHOT_KEY_PREFIX}${userId}`);
    if (!raw) return emptySnapshot();
    const parsed = JSON.parse(raw) as Partial<OfflineSnapshot>;
    return { ...emptySnapshot(), ...parsed };
  } catch {
    return emptySnapshot();
  }
}

const pendingSnapshotWrites = new Map<string, Promise<OfflineSnapshot>>();

export function writeOfflineSnapshot(
  userId: string,
  patch: Partial<OfflineSnapshot>
): Promise<OfflineSnapshot> {
  return updateOfflineSnapshot(userId, () => patch);
}

export function writeReadingPosition(userId: string, key: string, point: ResumePoint) {
  return updateOfflineSnapshot(userId, ({ readingPositions }) => {
    if ((readingPositions?.[key]?.changedAt ?? 0) >= point.changedAt) return {};
    return { readingPositions: { ...readingPositions, [key]: point } };
  });
}

export function writeOfflinePlaybackPosition(
  userId: string,
  itemId: string,
  position: { currentTime: number; changedAt: number; lastUpdate: number }
): Promise<OfflineSnapshot> {
  return updateOfflineSnapshot(userId, ({ playbackPositions }) => {
    if ((playbackPositions?.[itemId]?.changedAt ?? 0) > position.changedAt) return {};
    return { playbackPositions: { ...playbackPositions, [itemId]: position } };
  });
}

export function writeOfflineDownloads(
  userId: string,
  update: (downloads: StoredOfflineDownloadRecord[]) => StoredOfflineDownloadRecord[]
): Promise<OfflineSnapshot> {
  return updateOfflineSnapshot(userId, ({ downloads }) => ({ downloads: update(downloads) }), true);
}

async function updateOfflineSnapshot(
  userId: string,
  patch: (previous: OfflineSnapshot) => Partial<OfflineSnapshot>,
  durable = false
): Promise<OfflineSnapshot> {
  const key = `${SNAPSHOT_KEY_PREFIX}${userId}`;
  async function write() {
    const previous = readOfflineSnapshot(userId);
    const next = { ...previous, ...patch(previous) };
    if (iosListener && durable) {
      const value = JSON.stringify(next);
      const response = await fetchForListener('/ios/offline/save', {
        method: 'POST', body: JSON.stringify({ key, value }),
      });
      if (!response.ok) throw new Error('Could not save the download in offline storage');
      iosListener.rememberOfflineValue(key, value);
      return next;
    }
    if (durable && !await idbSet(key, next)) {
      throw new Error('Could not save the download in offline storage');
    }
    try {
      writeValue(key, JSON.stringify(next));
    } catch {
      if (durable) {
        await idbSet(key, previous);
        throw new Error('Could not save the download in offline storage');
      }
    }
    if (!durable) await idbSet(key, next);
    return next;
  }

  // Ordinary snapshot writes also preserve the latest durable download list.
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return await navigator.locks.request(key, write);
  }
  const previous = pendingSnapshotWrites.get(key);
  const next = previous ? previous.catch(() => {}).then(write) : write();
  pendingSnapshotWrites.set(key, next);
  return next.finally(() => {
    if (pendingSnapshotWrites.get(key) === next) pendingSnapshotWrites.delete(key);
  });
}

export async function hydrateOfflineSnapshot(
  userId: string
): Promise<OfflineSnapshot> {
  const key = `${SNAPSHOT_KEY_PREFIX}${userId}`;
  const fromIdb = await idbGet<Partial<OfflineSnapshot>>(key);
  if (fromIdb) {
    return { ...emptySnapshot(), ...fromIdb };
  }
  return readOfflineSnapshot(userId);
}

export function readOfflineMutations(userId: string): OfflineMutation[] {
  try {
    const raw = readValue(`${MUTATIONS_KEY_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineMutation[]) : [];
  } catch {
    return [];
  }
}

export function writeOfflineMutations(
  userId: string,
  mutations: OfflineMutation[]
): void {
  const key = `${MUTATIONS_KEY_PREFIX}${userId}`;
  try {
    writeValue(key, JSON.stringify(mutations));
  } catch {
    // Ignore storage errors
  }
  void idbSet(key, mutations);
}

export function enqueueOfflineMutation(
  userId: string,
  mutation: OfflineMutation
): OfflineMutation[] {
  const existing = readOfflineMutations(userId);
  if (mutation.type === 'reading_progress') {
    if (existing.some((m) => m.id === mutation.id && m.timestamp >= mutation.timestamp)) return existing;
    const next = [...existing.filter((m) => m.id !== mutation.id), mutation];
    writeOfflineMutations(userId, next);
    return next;
  }
  let filtered = existing;
  if (mutation.type === 'playback_progress') {
    const change = mutation;
    const previous = existing.find((m) => m.type === 'playback_progress' &&
      m.libraryItemId === change.libraryItemId);
    if (previous?.type === 'playback_progress') {
      // Keep only the latest position, but preserve independently replayable
      // listening intervals even if an older request failed out of order.
      const intervals = new Map<number,number>();
      for (const event of [previous, change]) {
        for (const row of event.listening ?? [{ changedAt:event.timestamp, seconds:event.timeListened }]) {
          if (row.seconds > 0) intervals.set(row.changedAt,row.seconds);
        }
      }
      const listening = Array.from(intervals, ([changedAt,seconds]) => ({changedAt,seconds}));
      mutation = { ...(previous.timestamp > change.timestamp ? previous : change), listening };
      filtered = existing.filter(m => m !== previous);
    }
  }
  const next = [...filtered, mutation];
  writeOfflineMutations(userId, next);
  return next;
}

export function clearOfflineMutations(userId: string): void {
  writeOfflineMutations(userId, []);
}

export function isOfflineOrNetworkError(err?: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (!err) return false;
  if (err instanceof TypeError) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('network') ||
      msg.includes('failed to fetch') ||
      msg.includes('offline')
    );
  }
  return false;
}
