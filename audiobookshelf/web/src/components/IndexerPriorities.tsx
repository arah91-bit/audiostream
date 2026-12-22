import { useEffect, useState } from 'react';
import { api } from '../api';

const sourceNames: Record<string,string> = {
  personal:'Personal Prowlarr · local downloaders', public:'Public Prowlarr · TorBox',
  account:'TorBox account inventory', spokarr:'Spokarr', librivox:'LibriVox',
};

export function IndexerPriorities() {
  const [sources,setSources] = useState<Awaited<ReturnType<typeof api.searchSources>>>([]);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api.searchSources(controller.signal).then(setSources).catch(() => {
      if (!controller.signal.aborted) setMessage('Could not load indexers.');
    });
    return () => controller.abort();
  }, []);
  async function update(action: () => Promise<unknown>, notice:string) {
    setBusy(true);
    try { await action(); setSources(await api.searchSources()); setMessage(notice); }
    catch { setMessage('Could not update the indexer list. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  return <section className="space-y-4">
    <h2 className="listening-title text-2xl">Search sources and indexers</h2>
    <p>Select the sources and indexers available for new searches. Priority 1 is the first choice among equivalent releases on a route. The default is 25.</p>
    <button type="button" disabled={busy} className="underline" onClick={() => void update(async () => {},'Indexers refreshed.')}>Refresh indexers</button>
    {sources.map(source => <fieldset key={source.route} disabled={busy} className="space-y-3 rounded border border-[var(--border-subtle)] p-4">
      <legend className="px-2 font-semibold">{sourceNames[source.route]}</legend>
      <label><input type="checkbox" checked={source.enabled} onChange={() => void update(
        () => api.enableSearchSource(source.route,0,!source.enabled),'Source updated.')} /> Search this source</label>
      <p className="text-sm">{source.status}{['public','personal'].includes(source.route) && ' · '+source.indexers.length+' eligible indexers'}</p>
      {source.indexers.map(row => <div key={row.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] py-2">
        <label><input type="checkbox" disabled={!source.enabled} checked={row.enabled} onChange={() => void update(
          () => api.enableSearchSource(source.route,row.id,!row.enabled),'Indexer updated.')} /> {row.name} <small>({row.protocol})</small></label>
        <label>Priority <select aria-label={row.name + ' priority'} disabled={!source.enabled || !row.enabled} value={row.priority}
          onChange={event => { const n = Number(event.target.value); void update(() => api.saveIndexerPriority(source.route,row.id,n),row.name+' priority saved.'); }}>
          {Array.from({length:50},(_,i) => <option key={i} value={i+1}>{i+1}</option>)}</select></label>
      </div>)}
    </fieldset>)}
    <p role="status">{message || (!sources.length && 'Loading indexers…')}</p>
  </section>;
}
