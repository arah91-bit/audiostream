import { useEffect, useState } from 'react';
import { api } from '../api';

export function OwnerActivity({ section }: {section: 'overview' | 'queue' | 'history'}) {
  const [activity, setActivity] = useState<Awaited<ReturnType<typeof api.ownerActivity>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const result = await api.ownerActivity(controller.signal);
        if (!controller.signal.aborted) { setActivity(result); setError(false); }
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
      ? <dl className="grid gap-4 sm:grid-cols-2">{[
        ['Listeners with progress in 30 days', activity.stats.listeners],
        ['Books with progress in 30 days', activity.stats.books],
        ['Listening hours in 30 days', ((activity.stats.seconds ?? 0) / 3600).toFixed(1)],
        ['Active acquisitions', rows?.length],
      ].map(([label, value]) => <div key={label} className="rounded-lg border border-[var(--border-subtle)] p-4"><dt>{label}</dt><dd className="text-3xl">{value}</dd></div>)}</dl>
      : rows?.length ? <ul className="divide-y">{rows.map(job => <li key={job.id + ':' + job.status} className="py-3">
        <strong>{job.title}</strong> · {job.status}<p>{job.message}</p>
        <time dateTime={new Date(job.updated).toISOString()}>{new Date(job.updated).toLocaleString()}</time>
      </li>)}</ul> : <p>{section === 'history' ? 'No completed or failed acquisitions.' : 'No active acquisitions in Saved.'}</p>)}
  </section>;
}
