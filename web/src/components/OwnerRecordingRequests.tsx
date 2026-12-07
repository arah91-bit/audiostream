import { useState } from 'react';
import type { RecordingRequest, RecordingRequestDelivery } from '@audiostream/shared';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function refresh() {
    setBusy(true);
    setError('');
    try {
      setRequests((await api.ownerRecordingRequests()).requests);
    } catch {
      setError('AudioStream could not load recording requests.');
    } finally {
      setBusy(false);
    }
  }

  async function resend(id: string) {
    setBusy(true);
    setError('');
    try {
      const { request } = await api.resendRecordingRequest(id);
      setRequests((current) => current?.map((item) => item.id === id ? request : item) ?? null);
    } catch {
      setError('AudioStream could not resend the alert.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="owner-recording-requests" className="space-y-3">
      <h2 id="owner-recording-requests" className="listening-title text-2xl">Recording requests</h2>
      <button type="button" className={buttonClass} disabled={busy} onClick={() => void refresh()}>
        {requests ? 'Refresh requests' : 'View requests'}
      </button>
      {error && <p role="alert">{error}</p>}
      {requests?.length === 0 && <p className="text-sm text-[var(--text-secondary)]">No recording requests.</p>}
      {requests && requests.length > 0 && (
        <ul className="space-y-2">
          {requests.map(({ id, title, author, performance, query, deliveryStatus }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] p-3">
              <div className="min-w-0 break-words">
                <h3 className="text-sm font-semibold">{title}</h3>
                {(author || performance) && <p className="text-sm">{[author, performance].filter(Boolean).join(' · ')}</p>}
                {query && query !== title && <p className="text-sm text-[var(--text-secondary)]">Original search: {query}</p>}
                <p role="status" className="text-sm text-[var(--text-secondary)]">{deliveryLabels[deliveryStatus]}</p>
              </div>
              {deliveryStatus !== 'delivered' && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy}
                  onClick={() => void resend(id)}
                  aria-label={`Resend alert for ${title}`}
                >
                  Resend alert
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
