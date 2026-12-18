import { useEffect, useState } from 'react';
import { api } from '../api';

function ActionCounts() {
  const [summary, setSummary] = useState<{ ebooks?: number; reports?: number; at: number }>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      const [ebooks, reports] = await Promise.allSettled([
        api.ownerEbooks(controller.signal), api.ownerReports(controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setSummary({
        ebooks: ebooks.status === 'fulfilled' ? ebooks.value?.items?.length : undefined,
        reports: reports.status === 'fulfilled' && Array.isArray(reports.value) ? reports.value.length : undefined,
        at: Date.now(),
      });
      timer = window.setTimeout(refresh, 30_000);
    };
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);

  return (
    <section aria-label="Items needing attention" className="space-y-2">
      <div className="grid gap-4 sm:grid-cols-2">
        {([['ebooks', 'Unresolved ebook imports'], ['reports', 'Open listener reports']] as const)
          .map(([id, label]) => (
            <a key={id} href={'#' + id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <span className="text-sm font-semibold text-[var(--accent)] underline underline-offset-4">{label}</span>
              <span className="mt-1 block font-semibold">
                {!summary ? 'Checking…' : summary[id] === 0 ? 'All clear' : summary[id] ?? 'Unavailable'}
              </span>
            </a>
          ))}
      </div>
      {summary && <p className="text-xs text-[var(--text-secondary)]">Last checked {new Date(summary.at).toLocaleTimeString()}</p>}
    </section>
  );
}

export function OwnerActivity({ section }: {section: 'overview' | 'queue' | 'history'}) {
  const [activity, setActivity] = useState<Awaited<ReturnType<typeof api.ownerActivity>>>();
  const [updated, setUpdated] = useState<number>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const result = await api.ownerActivity(controller.signal);
        if (!controller.signal.aborted) { setActivity(result); setUpdated(Date.now()); setError(false); }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000);
      }
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);
  const heading = { overview: 'Overview', queue: 'Acquisition queue', history: 'Acquisition history' }[section];
  const rows = section === 'history' ? activity?.history : activity?.grabs.filter(job => !['ready', 'failed'].includes(job.status));
  return <section className="space-y-4">
    <h2 className="listening-title text-2xl">{heading}</h2>
    {error && <p role="status">Activity is unavailable. Retrying…</p>}
    {!activity && !error && <p role="status">Loading activity…</p>}
    {activity && (section === 'overview'
      ? <><dl className="grid gap-4 sm:grid-cols-2">{[
        ['Listeners with progress in 30 days', activity.stats.listeners],
        ['Books with progress in 30 days', activity.stats.books],
        ['Listening hours in 30 days', ((activity.stats.seconds ?? 0) / 3600).toFixed(1)],
        ['Active acquisitions', rows?.length],
      ].map(([label, value]) => <div key={label} className="relative rounded-lg border border-[var(--border-subtle)] p-4"><dt>{label === 'Active acquisitions'
        ? <a className="text-[var(--accent)] underline after:absolute after:inset-0" href="#queue">Active acquisitions</a> : label}</dt>
        <dd className="text-3xl">{value}</dd></div>)}</dl>
        {updated && <p className="text-xs text-[var(--text-secondary)]">Activity updated {new Date(updated).toLocaleTimeString()}</p>}</>
      : rows?.length ? <ul className="divide-y">{rows.map(job => <li key={job.id + ':' + job.status} className="py-3">
        <strong>{job.title}</strong> · {job.status}<p>{job.message}</p>
        <time dateTime={new Date(job.updated).toISOString()}>{new Date(job.updated).toLocaleString()}</time>
      </li>)}</ul> : <p>{section === 'history' ? 'No completed or failed acquisitions.' : 'No active acquisitions in Saved.'}</p>)}
    {section === 'overview' && <ActionCounts />}
  </section>;
}
