import type {
  AuthUser,
  BookNote,
  BookNoteSyncEntry,
  BookRating,
  CatalogBook,
  HomeFeed,
  OfflineDownloadRecord,
  PlaybackPosition,
  PlayQueueItem,
  PlayQueueState,
  SavedBook,
  SeriesCharacterNote,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';

export type OfflineMutation =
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
      type: 'pin_book';
      bookId: string;
      pinned: boolean;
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
      duration: number;
      isFinished?: boolean;
      closeSession?: boolean;
      previousWrite?: Pick<PlaybackPosition, 'currentTime'> & { lastUpdate?: number; isFinished: boolean };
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
    }
  | {
      id: string;
      type: 'book_note';
      bookId: string;
      text: string | null;
      timestamp: number;
    }
  | {
      id: string;
      type: 'book_speed';
      libraryItemId: string;
      speed: number | null;
      timestamp: number;
    };

export interface OfflineSnapshot {
  user: AuthUser | null;
  home: HomeFeed | null;
  saved: SavedBook[];
  queue: PlayQueueState;
  preferences: UserPreferences | null;
  bookSpeeds?: Record<string, number>;
  bookNotes?: BookNote[];
  downloads: OfflineDownloadRecord[];
  lastPlayedItemId?: string | null;
  ratings?: BookRating[];
  seriesNotes?: SeriesCharacterNote[];
}

const SNAPSHOT_KEY_PREFIX = 'audiostream:offline:snapshot:';
const MUTATIONS_KEY_PREFIX = 'audiostream:offline:mutations:';
const LAST_USER_KEY = 'audiostream:offline:last-user';
const IDB_NAME = 'audiostream-offline-v1';
const IDB_STORE = 'kv';

function emptySnapshot(): OfflineSnapshot {
  return {
    user: null,
    home: null,
    saved: [],
    queue: { items: [], overridden: false, updatedAt: 0 },
    preferences: null,
    bookSpeeds: {},
    downloads: [],
    lastPlayedItemId: null,
  };
}

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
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
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function getLastKnownUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(LAST_USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function setLastKnownUser(user: AuthUser | null): void {
  try {
    if (user) {
      localStorage.setItem(LAST_USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(LAST_USER_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function readOfflineSnapshot(userId: string): OfflineSnapshot {
  try {
    const raw = localStorage.getItem(`${SNAPSHOT_KEY_PREFIX}${userId}`);
    if (!raw) return emptySnapshot();
    const parsed = JSON.parse(raw) as Partial<OfflineSnapshot>;
    return { ...emptySnapshot(), ...parsed };
  } catch {
    return emptySnapshot();
  }
}

export function writeOfflineSnapshot(
  userId: string,
  patch: Partial<OfflineSnapshot>
): OfflineSnapshot {
  const next: OfflineSnapshot = {
    ...readOfflineSnapshot(userId),
    ...patch,
  };
  const key = `${SNAPSHOT_KEY_PREFIX}${userId}`;
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors on mirror
  }
  void idbSet(key, next);
  return next;
}

export function rememberBookNotes(userId: string, entries: BookNoteSyncEntry[]): void {
  const notes = new Map(readOfflineSnapshot(userId).bookNotes?.map((note) => [note.bookId, note]));
  for (const { bookId, text, updatedAt } of entries) {
    if (text === null) notes.delete(bookId);
    else notes.set(bookId, { bookId, text, updatedAt });
  }
  writeOfflineSnapshot(userId, { bookNotes: [...notes.values()] });
}

export function rememberDownloadedPosition(
  userId: string,
  libraryItemId: string,
  { currentTime, lastUpdate }: PlaybackPosition
): void {
  const { downloads } = readOfflineSnapshot(userId);
  const record = downloads.find((entry) => entry.libraryItemId === libraryItemId);
  if (!record || (record.session.positionUpdatedAt ?? 0) > lastUpdate) return;
  writeOfflineSnapshot(userId, {
    downloads: downloads.map((entry) => entry === record
      ? { ...entry, session: { ...entry.session, currentTime, positionUpdatedAt: lastUpdate } }
      : entry),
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
    const raw = localStorage.getItem(`${MUTATIONS_KEY_PREFIX}${userId}`);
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
    localStorage.setItem(key, JSON.stringify(mutations));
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
  const next = existing.filter((entry) => {
    if (mutation.type === 'book_note' && entry.type === 'book_note') {
      if (entry.bookId !== mutation.bookId) return true;
      mutation = entry.timestamp > mutation.timestamp ? entry : mutation;
      return false;
    }
    if (mutation.type === 'book_speed' && entry.type === 'book_speed') {
      if (entry.libraryItemId !== mutation.libraryItemId) return true;
      mutation = entry.timestamp > mutation.timestamp ? entry : mutation;
      return false;
    }
    if (mutation.type !== 'playback_progress' || entry.type !== 'playback_progress') {
      return true;
    }
    if (entry.sessionId !== mutation.sessionId || entry.libraryItemId !== mutation.libraryItemId) {
      return true;
    }
    mutation = {
      ...(entry.timestamp > mutation.timestamp ? entry : mutation),
      timeListened: entry.timeListened + mutation.timeListened,
      closeSession: entry.closeSession || mutation.closeSession,
      previousWrite: mutation.previousWrite ?? entry.previousWrite,
    };
    return false;
  });
  next.push(mutation);
  writeOfflineMutations(userId, next);
  return next;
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
