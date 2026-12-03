import { useEffect, useState } from 'react';
import { catalogBookKey, type BookNote, type CatalogBook } from '@audiostream/shared';
import { api } from '../api';
import {
  enqueueOfflineMutation,
  isOfflineOrNetworkError,
  readOfflineMutations,
  readOfflineSnapshot,
  rememberBookNotes,
} from '../offline/offlineStore';

export interface BookNotesSync {
  userId: string;
  isOnline: boolean;
  pendingSyncCount: number;
  onPendingSyncCountChange: (count: number) => void;
}

function pendingNote(userId: string, bookId: string) {
  return readOfflineMutations(userId).find((entry) => entry.type === 'book_note' && entry.bookId === bookId);
}

function cachedNote(userId: string, bookId: string): BookNote | null {
  const pending = pendingNote(userId, bookId);
  if (pending?.type === 'book_note') {
    return pending.text === null ? null : { bookId, text: pending.text, updatedAt: pending.timestamp };
  }
  return readOfflineSnapshot(userId).bookNotes?.find((entry) => entry.bookId === bookId) ?? null;
}

export function bookNoteId(book: CatalogBook): string {
  const fallback = book.libraryItemId ? `abs::${book.libraryItemId}` : book.id;
  return catalogBookKey(book.title, book.authors[0] ?? '', fallback);
}

export function BookNotes({ bookId, sync }: { bookId: string; sync?: BookNotesSync }) {
  const { userId, isOnline = true, pendingSyncCount } = sync ?? {};
  const [draft, setDraft] = useState<string>();
  const [note, setNote] = useState<BookNote | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadAttempts, setLoadAttempts] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const text = draft ?? note?.text ?? '';

  useEffect(() => {
    const controller = new AbortController();
    setLoadFailed(false);
    setError(null);
    if (userId && (!isOnline || isOfflineOrNetworkError() || pendingNote(userId, bookId))) {
      setNote(cachedNote(userId, bookId));
      setLoading(false);
      return;
    }

    void api.getBookNote(bookId, controller.signal).then(({ note }) => {
      if (controller.signal.aborted) return;
      if (userId) {
        rememberBookNotes(userId, [note ?? { bookId, text: null, updatedAt: 0 }]);
        setNote(cachedNote(userId, bookId));
      } else {
        setNote(note);
      }
    }).catch((err) => {
      if (controller.signal.aborted) return;
      if (userId && isOfflineOrNetworkError(err)) {
        setNote(cachedNote(userId, bookId));
        return;
      }
      setLoadFailed(true);
      setError(err instanceof Error ? err.message : 'Failed to load note');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [bookId, userId, isOnline, pendingSyncCount, loadAttempts]);

  function queueNote(nextText: string | null) {
    if (!sync) return;
    const pending = pendingNote(sync.userId, bookId);
    const timestamp = Math.max(Date.now(), (pending?.timestamp ?? note?.updatedAt ?? 0) + 1);
    const mutations = enqueueOfflineMutation(sync.userId, {
      id: `book_note:${bookId}`,
      type: 'book_note',
      bookId,
      text: nextText,
      timestamp,
    });
    sync.onPendingSyncCountChange(mutations.length);
    setNote(cachedNote(sync.userId, bookId));
    setDraft(undefined);
    setNotice('Note will sync when online');
  }

  async function writeNote(action: 'save' | 'delete') {
    if (busy) return;
    const nextText = action === 'save' ? text : null;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (userId && (!isOnline || isOfflineOrNetworkError() || pendingNote(userId, bookId))) {
        queueNote(nextText);
        return;
      }

      let saved: BookNote | null = null;
      if (nextText === null) {
        await api.deleteBookNote(bookId);
      } else {
        ({ note: saved } = await api.saveBookNote(bookId, nextText));
      }
      if (userId) rememberBookNotes(userId, [saved ?? { bookId, text: null, updatedAt: 0 }]);
      setNote(saved);
      setDraft(undefined);
      setNotice(nextText === null ? 'Note deleted' : 'Note saved');
    } catch (err) {
      if (userId && isOfflineOrNetworkError(err)) queueNote(nextText);
      else setError(err instanceof Error ? err.message : 'Failed to update note');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      {loading ? (
        <p role="status" className="text-sm text-[var(--text-secondary)]">Loading note…</p>
      ) : loadFailed ? (
        <button type="button" onClick={() => { setLoading(true); setLoadAttempts((attempts) => attempts + 1); }} className="text-sm underline cursor-pointer">Retry</button>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void writeNote('save'); }} className="space-y-2">
          <textarea
            aria-label="Personal note"
            value={text}
            onChange={(event) => { setNotice(null); setDraft(event.target.value); }}
            disabled={busy}
            rows={6}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm"
          />
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={busy || !text.trim() || text === note?.text}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold disabled:opacity-50 cursor-pointer"
            >
              Save note
            </button>
            {note && <button type="button" disabled={busy} onClick={() => void writeNote('delete')} className="px-3 py-2 text-xs hover:text-red-400 disabled:opacity-50 cursor-pointer">Delete note</button>}
            {notice && <p role="status" className="text-xs text-[var(--text-secondary)]">{notice}</p>}
          </div>
        </form>
      )}
    </div>
  );
}
