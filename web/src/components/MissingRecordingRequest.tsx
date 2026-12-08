import { useState, type FormEvent } from 'react';
import type { SavedBook } from '@audiostream/shared';
import { api } from '../api';

const inputClass = 'block w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2';

export function MissingRecordingRequest({ query, onSaved }: { query: string; onSaved: (item: SavedBook) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(query);
  const [author, setAuthor] = useState('');
  const [performance, setPerformance] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const { request, item } = await api.requestRecording({ query, title, author, performance });
      onSaved(item);
      setOpen(false);
      setStatus(request.deliveryStatus === 'delivered' ? 'Saved. The admin has been notified.' : 'Saved for admin attention.');
    } catch {
      setError('AudioStream could not save your request. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="text-sm">
      {status && <p role="status">{status}</p>}
      {!open && !status && (
        <button type="button" onClick={() => setOpen(true)} className="rounded-lg border border-[var(--border-subtle)] px-3 py-2">
          Request a recording
        </button>
      )}
      {open && (
        <form onSubmit={submit} aria-label="Request a recording" className="space-y-3 rounded-2xl border border-[var(--border-subtle)] p-4">
          <label className="block">Title
            <input autoFocus required maxLength={500} className={inputClass} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="block">Author
            <input maxLength={300} className={inputClass} value={author} onChange={(event) => setAuthor(event.target.value)} />
          </label>
          <label className="block">Narrator or production (optional)
            <input maxLength={300} className={inputClass} value={performance} onChange={(event) => setPerformance(event.target.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="flex gap-3">
            <button type="submit" disabled={saving || !title.trim()} className="rounded-lg bg-[var(--accent)] px-3 py-2 font-semibold text-[var(--accent-contrast)] disabled:opacity-60">
              {saving ? 'Saving…' : 'Save request'}
            </button>
            <button type="button" disabled={saving} onClick={() => setOpen(false)} className="px-3 py-2">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
