import { useState, type FormEvent } from 'react';
import type { Edition, GroupingBook, GroupingCorrection } from '@audiostream/shared';
import { api } from '../api';

const buttonClass = 'min-h-11 rounded-lg border border-[var(--border-subtle)] px-3 text-sm font-semibold disabled:opacity-60';
const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';

function recordingLabel(edition: Edition) {
  const source = edition.libraryItemId
    ? 'Audiobookshelf'
    : edition.sources?.map(({ provider }) => ({
      audiobookdb: 'AudiobookDB', audnexus: 'Audnexus', hardcover: 'Hardcover', librivox: 'LibriVox',
    })[provider]).join(', ') || 'Spokarr';
  const reference = edition.libraryItemId ?? (edition.asins.join(', ') || edition.sources?.map(({ recordingId }) => recordingId).join(', '));
  return [
    edition.title,
    edition.narrators.join(', ') || 'Narrator unavailable',
    edition.language,
    edition.releaseDate?.slice(0, 4),
    reference ? `${source} (${reference})` : source,
  ].filter(Boolean).join(' · ');
}

function bookLabel(book: GroupingBook) {
  const title = [book.title, book.subtitle].filter(Boolean).join(' — ');
  return `${title} by ${book.authors.join(', ')}`;
}

export function OwnerBookGrouping() {
  const [title, setTitle] = useState('');
  const [compare, setCompare] = useState('');
  const [results, setResults] = useState<{ items: GroupingBook[]; libraryAvailable: boolean }>();
  const [activeQuery, setActiveQuery] = useState({ title: '', compare: '' });
  const [selected, setSelected] = useState<GroupingBook[]>([]);
  const [separating, setSeparating] = useState<GroupingBook | null>(null);
  const [recordings, setRecordings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function resetSelection() {
    setSelected([]);
    setSeparating(null);
    setRecordings([]);
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    const query = { title: title.trim(), compare: compare.trim() };
    if (!query.title) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setResults(await api.searchGroupingBooks(query.title, query.compare));
      setActiveQuery(query);
      resetSelection();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AudioStream could not search for books.');
    } finally {
      setBusy(false);
    }
  }

  async function correct(operation: GroupingCorrection['operation']) {
    const left = operation === 'combine'
      ? selected[0].recordings
      : separating!.recordings.filter(({ keys }) => recordings.includes(keys[0]));
    const right = operation === 'combine'
      ? selected[1].recordings
      : separating!.recordings.filter(({ keys }) => !recordings.includes(keys[0]));
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const collectKeys = (group: typeof left) => [...new Set(group.flatMap(({ keys }) => keys))];
      await api.correctBookGrouping({ operation, left: collectKeys(left), right: collectKeys(right) });
      setMessage(operation === 'combine' ? 'Books combined.' : 'Books separated.');
      resetSelection();
      setResults(undefined);
      setResults(await api.searchGroupingBooks(activeQuery.title, activeQuery.compare));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AudioStream could not update the book grouping.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="owner-grouping" className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
      <h2 id="owner-grouping" className="text-xl font-semibold">Book grouping</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Combine duplicate books or move recordings to a separate book. Changes apply to discovery for all listeners.
      </p>
      <form onSubmit={search} className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
        <label className="space-y-1 text-sm">
          <span>Book title</span>
          <input className={inputClass} value={title} onChange={(event) => setTitle(event.target.value)} required maxLength={500} />
        </label>
        <label className="space-y-1 text-sm">
          <span>Compare with another title</span>
          <input className={inputClass} value={compare} onChange={(event) => setCompare(event.target.value)} maxLength={500} />
        </label>
        <button type="submit" className={buttonClass} disabled={busy || !title.trim()}>Search books</button>
      </form>
      {results && !results.libraryAvailable && (
        <p className="text-sm text-[var(--text-secondary)]">To include library recordings, sign in to the player as an Audiobookshelf admin or verify the Audiobookshelf connection.</p>
      )}
      {results && !results.items.length && <p role="status">No books found.</p>}
      {results && results.items.length > 0 && (
        <fieldset disabled={busy} className="space-y-3">
          <legend className="mb-2 text-sm text-[var(--text-secondary)]">Select two books to combine, or choose recordings to separate.</legend>
          <ul className="space-y-3">
            {results.items.map((book) => {
              const label = bookLabel(book);
              const checked = selected.some(({ id }) => id === book.id);
              const choosing = separating?.id === book.id;
              return (
                <li key={book.id} className="space-y-2 rounded-lg border border-[var(--border-subtle)] px-3 py-2">
                  <label className="flex min-h-10 items-center gap-2 font-semibold">
                    <input
                      type="checkbox" aria-label={`Select ${label}`} checked={checked}
                      disabled={Boolean(separating) || (!checked && selected.length === 2)}
                      onChange={() => setSelected(checked ? selected.filter(({ id }) => id !== book.id) : [...selected, book])}
                    />
                    <span>{label}</span>
                  </label>
                  <ul className="space-y-1 text-sm text-[var(--text-secondary)]">
                    {book.recordings.map(({ keys, edition }) => (
                      <li key={keys[0]}>
                        {choosing ? (
                          <label className="flex min-h-9 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={recordings.includes(keys[0])}
                              onChange={(event) => setRecordings(event.target.checked
                                ? [...recordings, keys[0]]
                                : recordings.filter((key) => key !== keys[0]))}
                            />
                            {recordingLabel(edition)}
                          </label>
                        ) : recordingLabel(edition)}
                      </li>
                    ))}
                  </ul>
                  {choosing ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button" className={buttonClass}
                        disabled={!recordings.length || recordings.length === book.recordings.length}
                        onClick={() => void correct('separate')}
                      >Separate books</button>
                      <button type="button" className={buttonClass} onClick={resetSelection}>Cancel</button>
                    </div>
                  ) : book.recordings.length > 1 && (
                    <button
                      type="button" className={buttonClass} disabled={Boolean(separating) || selected.length > 0}
                      aria-label={`Choose recordings to separate for ${label}`}
                      onClick={() => setSeparating(book)}
                    >Choose recordings to separate</button>
                  )}
                </li>
              );
            })}
          </ul>
          <button type="button" className={buttonClass} disabled={selected.length !== 2} onClick={() => void correct('combine')}>
            Combine books
          </button>
        </fieldset>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
