import { useEffect, useState } from 'react';
import { catalogBookKey, type BookNote, type CatalogBook } from '@audiostream/shared';
import { api } from '../api';

export function bookNoteId(book: CatalogBook): string {
  const fallback = book.libraryItemId ? `abs::${book.libraryItemId}` : book.id;
  return catalogBookKey(book.title, book.authors[0] ?? '', fallback);
}

export function BookNotes({ bookId }: { bookId: string }) {
  const [text, setText] = useState('');
  const [note, setNote] = useState<BookNote | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadAttempts, setLoadAttempts] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadFailed(false);
    setError(null);
    void api.getBookNote(bookId, controller.signal).then(({ note }) => {
      if (controller.signal.aborted) return;
      setNote(note);
      setText(note?.text ?? '');
    }).catch((err) => {
      if (controller.signal.aborted) return;
      setLoadFailed(true);
      setError(err instanceof Error ? err.message : 'Failed to load note');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [bookId, loadAttempts]);

  async function writeNote(action: 'save' | 'delete') {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (action === 'save') {
        const { note } = await api.saveBookNote(bookId, text);
        setNote(note);
        setNotice('Note saved');
      } else {
        await api.deleteBookNote(bookId);
        setNote(null);
        setText('');
        setNotice('Note deleted');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update note');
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
        <button type="button" onClick={() => setLoadAttempts((attempts) => attempts + 1)} className="text-sm underline cursor-pointer">Retry</button>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void writeNote('save'); }} className="space-y-2">
          <textarea
            aria-label="Personal note"
            value={text}
            onChange={(event) => { setNotice(null); setText(event.target.value); }}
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
