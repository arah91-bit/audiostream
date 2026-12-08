import { useEffect, useState } from 'react';
import { api } from '../api';

export function IndexerPriorities() {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof api.indexerPriorities>>>([]);
  const [route, setRoute] = useState('personal');
  const [id, setId] = useState('');
  const [priority, setPriority] = useState('25');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api.indexerPriorities(controller.signal).then(setRows).catch(() => {
      if (!controller.signal.aborted) setMessage('Could not load priorities.');
    });
    return () => controller.abort();
  }, []);
  return <section className="space-y-3">
    <h2 className="listening-title text-2xl">Indexer priorities</h2>
    <p>When matching releases have equal quality on the same Prowlarr route, the lower number wins. Each indexer starts at 25.</p>
    <ul>{rows.map(row => <li key={row.route + row.id}>{row.route} · Indexer {row.id} · Priority {row.priority}</li>)}</ul>
    <form className="flex flex-wrap items-end gap-3" onSubmit={async event => {
      event.preventDefault();
      setBusy(true);
      try {
        await api.saveIndexerPriority(route, Number(id), Number(priority));
        setRows(await api.indexerPriorities()); setMessage('Priority saved.');
      } catch { setMessage('Could not update priorities.'); }
      finally { setBusy(false); }
    }}>
      <label className="grid">Prowlarr route<select value={route} onChange={e => setRoute(e.target.value)}>
        <option value="personal">Personal</option><option value="public">Public</option></select></label>
      <label className="grid">Indexer ID<input required type="number" min="1" max="2147483647" value={id} onChange={e => setId(e.target.value)} /></label>
      <label className="grid">Priority<input required type="number" min="1" max="50" value={priority} onChange={e => setPriority(e.target.value)} /></label>
      <button disabled={busy}>Save priority</button>
    </form>
    {message && <p role="status">{message}</p>}
  </section>;
}
