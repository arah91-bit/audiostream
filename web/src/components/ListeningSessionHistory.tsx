import { useCallback, useId, useState } from 'react';
import { ChevronDown, History } from 'lucide-react';
import { api, formatDuration, formatTimestamp } from '../api';
import { useStatsRequest } from './listeningStats';

const sessionDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const pageButton = 'min-h-9 rounded-lg border border-[var(--border-subtle)] px-3 text-xs font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-default';

function SessionPage({
  itemId,
  page,
  isOnline,
  onChangePage,
}: {
  itemId: string;
  page: number;
  isOnline: boolean;
  onChangePage: (page: number) => void;
}) {
  const load = useCallback(
    (signal: AbortSignal) => api.itemListeningSessions(itemId, page, signal),
    [itemId, page]
  );
  const result = useStatsRequest(load, isOnline);

  if (result.status !== 'ready') {
    const messages = {
      offline: 'Connect to the internet to see listening sessions.',
      error: 'Could not load listening sessions.',
      loading: 'Loading listening sessions…',
    };
    return <p role="status">{messages[result.status]}</p>;
  }

  const { sessions, numPages, total } = result.data;
  if (total === 0) return <p>No listening sessions yet.</p>;

  return (
    <>
      <ul className="divide-y divide-[var(--border-subtle)]">
        {sessions.map((session) => {
          const date = new Date(`${session.date}T12:00:00`);
          return (
            <li key={session.id} className="flex flex-wrap justify-between gap-x-3 py-2">
              <div>
                <div className="font-semibold text-[var(--text-primary)]">
                  {Number.isNaN(date.getTime()) ? 'Unknown date' : (
                    <time dateTime={session.date}>{sessionDate.format(date)}</time>
                  )}
                </div>
                <div className="text-xs">
                  {formatTimestamp(session.startTime)} to {formatTimestamp(session.currentTime)}
                </div>
              </div>
              <span>{formatDuration(session.timeListening)} listened</span>
            </li>
          );
        })}
      </ul>
      {(numPages > 1 || page > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <button type="button" className={pageButton} disabled={page === 0} onClick={() => onChangePage(page - 1)}>
            Newer sessions
          </button>
          <button type="button" className={pageButton} disabled={page + 1 >= numPages} onClick={() => onChangePage(page + 1)}>
            Older sessions
          </button>
        </div>
      )}
    </>
  );
}

export function ListeningSessionHistory({ itemId, isOnline }: { itemId: string; isOnline: boolean }) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);

  return (
    <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)]">
      <button
        type="button"
        aria-controls={panelId}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-center gap-2 px-3 text-left text-sm font-semibold text-[var(--text-primary)] cursor-pointer"
      >
        <History className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
        Listening session history
        <ChevronDown className={`ml-auto h-4 w-4 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      <div id={panelId} hidden={!open} className="border-t border-[var(--border-subtle)] px-3 py-3 text-sm text-[var(--text-secondary)]">
        {open && <SessionPage key={page} itemId={itemId} page={page} isOnline={isOnline} onChangePage={setPage} />}
      </div>
    </section>
  );
}
