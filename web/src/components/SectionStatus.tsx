import { useState } from 'react';
import { readCatalogCache, writeCatalogCache } from '../catalogCache';

export type Section = 'home' | 'browse' | 'saved' | 'queue' | 'ebooks';
type State = 'loading' | 'failed' | 'ready';
const labels = {home: 'Home', browse: 'Browse', saved: 'Saved books', queue: 'Play queue', ebooks: 'Ebooks'};

export function useSectionStatus(listener: string) {
  const [states, setStates] = useState<Partial<Record<Section, State>>>({});
  const key = (section: Section) => JSON.stringify([listener, 'last-refresh', section]);
  function mark(section: Section, state: State) {
    setStates(prev => prev[section] === state ? prev : { ...prev, [section]: state });
    if (state === 'ready') writeCatalogCache(key(section), Date.now());
  }
  function status(section: Section, retry: () => void, cached: boolean) {
    const state = states[section];
    if (!state || state === 'ready' || (state === 'loading' && cached)) return null;
    const last = cached && readCatalogCache<number>(key(section));
    if (state === 'loading') return <p role="status" className="text-sm">Loading {labels[section]}…</p>;
    return <div key={section} className="flex flex-wrap justify-between items-center gap-2 rounded-xl border border-[var(--border-subtle)] px-3 text-sm">
      <p role="status">Could not refresh {labels[section]}.{cached && (' Showing saved data' + (last ? ' from ' + new Date(last).toLocaleString() : '') + '.')}</p>
      <button type="button" onClick={retry} className="min-h-12 text-[var(--accent)] font-semibold">Retry {labels[section]}</button>
    </div>;
  }
  return { status, mark, unavailable: (section: Section) => states[section] !== 'ready' };
}
