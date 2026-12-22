import type { AudioBookmark } from '@audiostream/shared';
import { iosListener } from '../androidListener';
import { api } from '../api';

// A recording and a second identify the same bookmark in both library backends.
type Edit = { mark: AudioBookmark; remove: boolean; revision: string };
type Store = { marks: AudioBookmark[]; edits: Edit[] };
const storageKey = (listener: string) => 'audiostream:offline:bookmarks:' + listener;
export const bookmarksChanged = 'audiostream:bookmarks-changed';

export function readMarks(listener: string): Store {
  const key = storageKey(listener);
  const raw = iosListener ? iosListener.readOfflineValue(key) : localStorage.getItem(key);
  return raw ? JSON.parse(raw) : { marks: [], edits: [] };
}

function write(listener: string, store: Store) {
  const key = storageKey(listener);
  const raw = JSON.stringify(store);
  if (iosListener) iosListener.writeOfflineValue(key, raw);
  else localStorage.setItem(key, raw);
  window.dispatchEvent(new Event(bookmarksChanged));
}

function apply(marks: AudioBookmark[], edit: Edit) {
  const { mark } = edit;
  const next = marks.filter(m => m.libraryItemId !== mark.libraryItemId || m.time !== mark.time);
  if (!edit.remove) next.push(mark);
  return next;
}

export function editMark(listener: string, mark: AudioBookmark, remove = false) {
  const store = readMarks(listener);
  const edit = { mark, remove, revision: crypto.getRandomValues(new Uint32Array(4)).join('-') };
  store.edits = store.edits.filter(e => e.mark.time !== mark.time || e.mark.libraryItemId !== mark.libraryItemId);
  store.edits.push(edit);
  store.marks = apply(store.marks, edit);
  write(listener, store);
}

const syncing = new Map<string, Promise<void>>();
export async function syncMarks(listener: string, refresh?: string) {
  const key = storageKey(listener);
  async function reconcile() {
    const recordings = new Set(readMarks(listener).edits.map(e => e.mark.libraryItemId));
    if (refresh) recordings.add(refresh);
    for (const id of recordings) {
      const { bookmarks } = await api.listBookmarks(id, listener);
      if (!Array.isArray(bookmarks)) throw new Error('Bookmarks unavailable');
      let remote = bookmarks.map(mark => ({ ...mark, libraryItemId: id }));
      const edits = readMarks(listener).edits.filter(e => e.mark.libraryItemId === id);
      for (const edit of edits) {
        const { mark } = edit;
        const existing = remote.find(m => m.time === mark.time);
        // Check before retrying a request whose response may have been lost.
        if (edit.remove) {
          if (existing) await api.deleteBookmark(id, mark.time, listener);
        } else if (existing?.title !== mark.title) {
          await api.createBookmark(id, mark.title, mark.time, listener);
        }
        remote = apply(remote, edit);
      }
      const store = readMarks(listener);
      store.edits = store.edits.filter(e => !edits.some(sent => sent.revision === e.revision));
      // Keep newer edits made while the requests were in flight.
      store.marks = store.edits.reduce(apply, [...store.marks.filter(m => m.libraryItemId !== id), ...remote]);
      write(listener, store);
    }
  }
  const last = syncing.get(key) ?? Promise.resolve();
  const task = last.catch(() => {}).then(async () => navigator.locks
    ? navigator.locks.request(key, reconcile) : reconcile());
  syncing.set(key, task);
  try { await task; } finally { if (syncing.get(key) === task) syncing.delete(key); }
}
