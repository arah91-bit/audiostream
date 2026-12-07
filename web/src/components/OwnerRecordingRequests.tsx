import { useState } from 'react';
import type { CatalogBook, RecordingRequest, RecordingRequestDelivery } from '@audiostream/shared';
import { api } from '../api';

const deliveryLabels: Record<RecordingRequestDelivery, string> = {
  pending: 'Alert pending',
  delivered: 'Alert delivered',
  failed: 'Alert delivery failed',
  unavailable: 'Pushbullet unavailable',
};

const buttonClass = 'min-h-11 rounded-lg border border-[var(--border-subtle)] px-3 text-sm font-semibold disabled:opacity-60';

export function OwnerRecordingRequests() {
  const [requests, setRequests] = useState<RecordingRequest[] | null>(null);
  const [linking, setLinking] = useState<{ id: string; query: string; items?: CatalogBook[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  function remove(id: string) {
    setRequests((current) => current?.filter((item) => item.id !== id) ?? null);
    setLinking((current) => current?.id === id ? null : current);
  }

  function refresh() {
    return run(async () => {
      setRequests((await api.ownerRecordingRequests()).requests);
      setLinking(null);
    }, 'AudioStream could not load recording requests.');
  }

  function retry(id: string) {
    return run(async () => {
      const { outcome } = await api.retryRecordingRequest(id);
      if (outcome === 'fulfilled') {
        remove(id);
        setMessage('Matching library item found.');
      } else {
        setMessage(outcome === 'acquiring'
          ? 'Acquisition started. The request stays open until the recording arrives.'
          : 'No confident match ready to acquire. The request is still open.');
      }
    }, 'AudioStream could not retry the request.');
  }

  function searchLibrary() {
    if (!linking?.query.trim()) return;
    return run(async () => {
      const { items } = await api.searchRequestLibrary(linking.query.trim());
      setLinking({ ...linking, items });
    }, 'AudioStream could not search the library.');
  }

  function link(id: string, libraryItemId: string) {
    return run(async () => {
      await api.linkRecordingRequest(id, libraryItemId);
      remove(id);
      setMessage('Library item linked.');
    }, 'AudioStream could not link the library item.');
  }

  function dismiss(id: string) {
    return run(async () => {
      await api.dismissRecordingRequest(id);
      remove(id);
      setMessage('Request closed.');
    }, 'AudioStream could not close the request.');
  }

  function resend(id: string) {
    return run(async () => {
      const { request } = await api.resendRecordingRequest(id);
      setRequests((current) => current?.map((item) => item.id === id ? request : item) ?? null);
    }, 'AudioStream could not resend the alert.');
  }

  return (
    <section aria-labelledby="owner-recording-requests" className="space-y-3">
      <h2 id="owner-recording-requests" className="listening-title text-2xl">Recording requests</h2>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void refresh()}>
        {requests ? 'Refresh requests' : 'View requests'}
      </button>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {requests?.length === 0 && <p className="text-sm text-[var(--text-secondary)]">No recording requests.</p>}
      {requests && requests.length > 0 && (
        <ul className="space-y-2">
          {requests.map(({ id, title, author, performance, query, deliveryStatus }) => (
            <li key={id} className="space-y-3 rounded-lg border border-[var(--border-subtle)] p-3">
              <div className="min-w-0 break-words">
                <h3 className="text-sm font-semibold">{title}</h3>
                {(author || performance) && <p className="text-sm">{[author, performance].filter(Boolean).join(' · ')}</p>}
                {query && query !== title && <p className="text-sm text-[var(--text-secondary)]">Original search: {query}</p>}
                <p role="status" className="text-sm text-[var(--text-secondary)]">{deliveryLabels[deliveryStatus]}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} disabled={busy} aria-label={`Retry now for ${title}`} onClick={() => void retry(id)}>
                  Retry now
                </button>
                <button type="button" className={buttonClass} disabled={busy} aria-label={`Link library item for ${title}`} onClick={() => setLinking({ id, query: title })}>
                  Link library item
                </button>
                <button type="button" className={buttonClass} disabled={busy} aria-label={`Dismiss ${title}`} onClick={() => void dismiss(id)}>
                  Dismiss
                </button>
                {deliveryStatus !== 'delivered' && (
                  <button type="button" className={buttonClass} disabled={busy} aria-label={`Resend alert for ${title}`} onClick={() => void resend(id)}>
                    Resend alert
                  </button>
                )}
              </div>
              {linking?.id === id && (
                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <form className="flex flex-wrap gap-2" onSubmit={(event) => {
                    event.preventDefault();
                    void searchLibrary();
                  }}>
                    <input
                      type="search" aria-label="Library title or author" value={linking.query}
                      disabled={busy} maxLength={500}
                      className="min-w-36 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
                      onChange={(event) => setLinking({ id, query: event.target.value })}
                    />
                    <button className={buttonClass} disabled={busy || !linking.query.trim()}>Search library</button>
                    <button type="button" className={buttonClass} disabled={busy} onClick={() => setLinking(null)}>Cancel</button>
                  </form>
                  {linking.items?.length === 0 && <p className="text-sm">No playable library items found.</p>}
                  {linking.items?.map((item) => item.libraryItemId && (
                    <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                      <div className="text-sm">
                        <p className="font-semibold">{item.title}</p>
                        <p className="text-[var(--text-secondary)]">
                          {[...item.authors, ...item.defaultEdition.narrators, item.defaultEdition.minutes && `${item.defaultEdition.minutes} min`].filter(Boolean).join(' · ')}
                        </p>
                      </div>
                      <button type="button" className={buttonClass} disabled={busy} onClick={() => void link(id, item.libraryItemId!)} aria-label={`Link ${item.title}`}>
                        Link
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
