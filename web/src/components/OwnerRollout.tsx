import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function OwnerRollout() {
  const [rollout, setRollout] = useState<Awaited<ReturnType<typeof api.ownerRollout>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const result = await api.ownerRollout(controller.signal);
        if (controller.signal.aborted) return;
        setRollout(result);
        setFailed(false);
      } catch (error) {
        if (controller.signal.aborted) return;
        setRollout(undefined);
        if (error instanceof ApiError && error.status === 404) {
          setFailed(false);
          return;
        }
        setFailed(true);
      }
      timer = window.setTimeout(refresh, 60_000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);

  if (failed) return <p role="alert">Could not load the listener rollout. Retrying in a minute.</p>;
  if (!rollout) return null;
  const enabled = rollout.listeners.filter(listener => !listener.disabled);
  const verified = enabled.filter(listener => listener.devices > 0).length;
  return (
    <section aria-labelledby="listener-rollout" className="space-y-3">
      <h2 id="listener-rollout" className="listening-title text-2xl">Listener rollout</h2>
      <p className="text-sm text-[var(--text-secondary)]">
        Started {date.format(rollout.startedAt)}. Review on {date.format(rollout.reviewAt)}.
        {' '}Audiobookshelf stays online after the review date.
      </p>
      {!rollout.sourceMatches ? (
        <p role="alert">The Audiobookshelf source has changed. Check the server and library before continuing.</p>
      ) : (
        <>
          <p>{verified} of {enabled.length} enabled accounts have a verified session.</p>
          <ul aria-label="Listener sessions" className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-sm">
            {rollout.listeners.map(listener => (
              <li key={listener.username} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
                <strong className="min-w-0 break-words">{listener.username}</strong>
                <div className="text-[var(--text-secondary)]">
                  {listener.disabled ? 'Disabled' : listener.devices > 0
                    ? <>{listener.devices} verified {listener.devices === 1 ? 'session' : 'sessions'}
                      {listener.lastSeen != null && <> · Last seen {date.format(listener.lastSeen)}</>}</>
                    : 'Waiting for a session'}
                  {listener.restricted && !listener.disabled && <p className="font-semibold text-[var(--text-primary)]">Review access restrictions</p>}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
