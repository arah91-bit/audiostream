import { useCallback, useId, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { ListeningStats } from '@audiostream/shared';
import { api, formatDuration } from '../api';
import { activeListeningStreak, listeningDateKey, useStatsRequest } from './listeningStats';

const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const sectionClass = 'rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4';

function DailyListeningChart({ days, now }: { days: ListeningStats['days']; now: Date }) {
  const descriptionId = useId();
  const activity = Array.from({ length: 14 }, (_, index) => {
    const date = new Date(now);
    date.setDate(date.getDate() - (13 - index));
    const key = listeningDateKey(date);
    return { key, label: shortDate.format(date), seconds: days[key] ?? 0 };
  });
  const maxSeconds = Math.max(1, ...activity.map((day) => day.seconds));

  return (
    <div role="img" aria-label="14 days of listening activity" aria-describedby={descriptionId}>
      <span id={descriptionId} className="sr-only">
        {activity.map((day) => `${day.label}, ${formatDuration(day.seconds)}`).join('. ')}
      </span>
      <div aria-hidden="true" className="grid h-24 grid-cols-[repeat(14,minmax(0,1fr))] items-end gap-1 border-b border-[var(--border-subtle)] pb-1 sm:gap-2">
        {activity.map((day) => (
          <div
            key={day.key}
            title={`${day.label} · ${formatDuration(day.seconds)}`}
            className={`rounded-t-sm ${day.seconds > 0 ? 'bg-[var(--accent)]' : 'bg-[var(--border-subtle)]'}`}
            style={{ height: `max(2px, ${Math.max(0, day.seconds) / maxSeconds * 100}%)` }}
          />
        ))}
      </div>
      <div aria-hidden="true" className="mt-2 flex justify-between text-xs text-[var(--text-secondary)]">
        <span>{activity[0].label}</span><span>{activity[13].label}</span>
      </div>
    </div>
  );
}

function ListeningOverview({ data, now }: { data: ListeningStats; now: Date }) {
  const streak = activeListeningStreak(data.days, now);
  return (
    <>
      <section className={`${sectionClass} space-y-4`} aria-labelledby="listening-activity">
        <dl className="flex flex-wrap gap-x-8 gap-y-3">
          <div>
            <dt className="text-sm text-[var(--text-secondary)]">Total time listened</dt>
            <dd className="text-3xl font-bold tabular-nums">{formatDuration(data.totalTime)}</dd>
          </div>
          <div>
            <dt className="text-sm text-[var(--text-secondary)]">Active streak</dt>
            <dd className="text-3xl font-bold tabular-nums">{streak} {streak === 1 ? 'day' : 'days'}</dd>
          </div>
        </dl>
        <h2 id="listening-activity" className="border-t border-[var(--border-subtle)] pt-4 font-semibold">
          Daily listening
        </h2>
        {data.totalTime <= 0 && <p className="text-sm text-[var(--text-secondary)]">No listening activity yet.</p>}
        <DailyListeningChart days={data.days} now={now} />
      </section>
      <section className={sectionClass} aria-labelledby="finished-audiobooks">
        <h2 id="finished-audiobooks" className="font-semibold">Finished audiobooks ({data.finishedBooks.length})</h2>
        {data.finishedBooks.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--text-secondary)]">No finished audiobooks yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-[var(--border-subtle)]">
            {data.finishedBooks.map((book) => (
              <li key={book.libraryItemId} className="flex flex-wrap items-baseline justify-between gap-x-3 py-2 text-sm">
                <span>{book.title ?? 'Unavailable audiobook'}</span>
                {book.finishedAt !== null && (
                  <time className="text-xs text-[var(--text-secondary)]" dateTime={new Date(book.finishedAt).toISOString()}>
                    {fullDate.format(book.finishedAt)}
                  </time>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function YearReview({ year, isOnline }: { year: number; isOnline: boolean }) {
  const load = useCallback((signal: AbortSignal) => api.yearListeningStats(year, signal), [year]);
  const result = useStatsRequest(load, isOnline);
  if (result.status !== 'ready') {
    return (
      <p role="status" className="text-sm text-[var(--text-secondary)]">
        {result.status === 'error' ? 'Could not load this year’s listening stats.' : 'Loading year in review…'}
      </p>
    );
  }
  const { data } = result;
  if (data.totalListeningTime <= 0 && data.numBooksFinished === 0) {
    return <p className="text-sm text-[var(--text-secondary)]">No listening history for {year}.</p>;
  }
  return (
    <>
      <dl className="flex flex-wrap gap-x-8 gap-y-3">
        <div>
          <dt className="text-sm text-[var(--text-secondary)]">Time listened</dt>
          <dd className="text-xl font-semibold tabular-nums">{formatDuration(data.totalListeningTime)}</dd>
        </div>
        <div>
          <dt className="text-sm text-[var(--text-secondary)]">Books listened to</dt>
          <dd className="text-xl font-semibold tabular-nums">{data.numBooksListened}</dd>
        </div>
        <div>
          <dt className="text-sm text-[var(--text-secondary)]">Books finished</dt>
          <dd className="text-xl font-semibold tabular-nums">{data.numBooksFinished}</dd>
        </div>
      </dl>
      {data.topAuthors.length > 0 && (
        <div className="border-t border-[var(--border-subtle)] pt-3 text-sm">
          <h3 className="font-semibold">Top authors</h3>
          <ol className="mt-1 space-y-1">
            {data.topAuthors.map((author) => <li key={author.name}>{author.name}</li>)}
          </ol>
        </div>
      )}
    </>
  );
}

export function StatsView({ isOnline, onBack }: { isOnline: boolean; onBack: () => void }) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const [year, setYear] = useState(currentYear);
  const result = useStatsRequest(api.listeningStats, isOnline);

  return (
    <div className="space-y-4 pb-8">
      <header>
        <button
          type="button"
          onClick={onBack}
          className="mb-2 flex min-h-10 items-center gap-1 text-sm text-[var(--text-secondary)] cursor-pointer"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" /> Settings
        </button>
        <h1 className="text-2xl font-bold tracking-tight">Listening Stats</h1>
      </header>
      {result.status === 'offline' ? (
        <p role="status" className={sectionClass}>Connect to the internet to see your listening stats.</p>
      ) : (
        <>
          {result.status === 'ready' ? <ListeningOverview data={result.data} now={now} /> : (
            <p role="status" className={sectionClass}>
              {result.status === 'error' ? 'Could not load your listening stats.' : 'Loading listening stats…'}
            </p>
          )}
          <section className={`${sectionClass} space-y-4`} aria-labelledby="year-review">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="year-review" className="font-semibold">Year in Review</h2>
              <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                Year
                <select
                  value={year}
                  onChange={(event) => setYear(Number(event.target.value))}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-2 text-[var(--text-primary)]"
                >
                  {Array.from({ length: currentYear - 1999 }, (_, index) => {
                    const option = currentYear - index;
                    return <option key={option} value={option}>{option}</option>;
                  })}
                </select>
              </label>
            </div>
            <YearReview key={year} year={year} isOnline={isOnline} />
          </section>
        </>
      )}
    </div>
  );
}
