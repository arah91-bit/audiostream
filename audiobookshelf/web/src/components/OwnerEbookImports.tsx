import { useEffect, useState, type FormEvent } from 'react';
import type { OwnerEbookImport } from '@audiostream/shared';
import { api, ApiError } from '../api';

const statusLabels = {
  failed: 'Import failed',
  'needs-review': 'Edition needs review',
  unavailable: 'No matching ebook found',
};
const inputClass = 'min-h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3';
const muted = 'text-sm text-[var(--text-secondary)]';

function isDownloadLink(value: string) {
  try {
    const link = new URL(value);
    return link.protocol === 'https:' && !link.username && !link.password;
  } catch {
    return false;
  }
}

export function OwnerEbookImports({ alertsConfigured }: { alertsConfigured: boolean }) {
  const [items, setItems] = useState<OwnerEbookImport[]>([]);
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const item = items[index];

  function select(next: number) {
    setIndex(next);
    setUrl('');
    setError('');
    setMessage('');
  }

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    void api.ownerEbooks(controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setItems(items);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Could not load ebook requests. Refresh to try again.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [loading]);

  async function importEbook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (importing || !item || !url.trim()) return;
    if (!isDownloadLink(url)) {
      setError('Use a direct HTTPS link without a username or password.');
      return;
    }
    setImporting(true);
    setError('');
    setMessage('');
    try {
      const { format } = await api.importOwnerEbook(item, url.trim());
      setItems(items.filter((entry) => entry !== item));
      select(0);
      setMessage(`Imported ${format.toUpperCase()} of ${item.title} for ${item.userId}.`);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'Could not confirm the import. Refresh to check its status.');
    } finally {
      setImporting(false);
    }
  }

  return (
    <section id="ebooks" aria-labelledby="ebook-imports" className="space-y-3 border-b border-[var(--border-subtle)] pb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="ebook-imports" className="listening-title text-2xl">Ebook imports</h2>
        <button type="button" disabled={loading || importing} aria-label="Refresh ebook requests"
          className="min-h-11 px-2 text-sm font-semibold underline underline-offset-4 disabled:opacity-60"
          onClick={() => { select(0); setItems([]); setLoading(true); }}>
          Refresh
        </button>
      </div>
      {loading && <p role="status" className={muted}>Checking ebook requests…</p>}
      {!loading && !error && !item && <p className={muted}>No ebook imports need attention.</p>}
      {message && <p role="status" className="break-words text-sm font-semibold">{message}</p>}
      {item && (
        <form onSubmit={importEbook} className="space-y-3">
          {items.length > 1 && (
            <label className="block space-y-1">
              <span className="text-sm font-semibold">Ebook request</span>
              <select className={inputClass} value={index} disabled={importing}
                onChange={(event) => select(Number(event.target.value))}>
                {items.map((entry, i) => (
                  <option key={i} value={i}>{entry.title} · {entry.userId}</option>
                ))}
              </select>
            </label>
          )}
          <div className="break-words">
            <h3 className="font-semibold">{item.title}</h3>
            <p className={muted}>{[item.authors.join(', '), item.asin].filter(Boolean).join(' · ')}</p>
            <p className={muted}>{statusLabels[item.status]} · Listener <bdi>{item.userId}</bdi></p>
          </div>
          <div className="space-y-1">
            <label className="block text-sm font-semibold" htmlFor="ebook-download-url">Download URL</label>
            <p id="ebook-link-help" className={muted}>
              Paste a public HTTPS link directly to an EPUB or PDF up to 64 MiB. Links that redirect or require sign-in won’t work.
            </p>
            <div className="flex flex-wrap gap-3">
              <input id="ebook-download-url" type="url" value={url} disabled={importing} required maxLength={8192}
                aria-describedby="ebook-link-help" placeholder="https://example.org/book.epub"
                autoComplete="off" autoCapitalize="none" spellCheck={false}
                className={`${inputClass} min-w-0 flex-1 basis-64`}
                onChange={(event) => { setUrl(event.target.value); setError(''); setMessage(''); }} />
              <button type="submit" disabled={importing || !url.trim()}
                className="min-h-11 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--accent-contrast)] disabled:opacity-60">
                {importing ? 'Downloading and checking…' : 'Import ebook'}
              </button>
            </div>
          </div>
        </form>
      )}
      {error && <p className="break-words text-sm" role="alert">{error}</p>}
      {!alertsConfigured && (
        <p className={muted}>
          <a href="#installation" className="font-semibold underline underline-offset-4"
            onClick={() => document.getElementById('installation')?.setAttribute('open', '')}>
            Set up Pushbullet alerts
          </a> for future import failures.
        </p>
      )}
    </section>
  );
}
