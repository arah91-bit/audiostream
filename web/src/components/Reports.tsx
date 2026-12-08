import { useEffect, useState } from 'react';
import { api } from '../api';

export function ReportProblem({title, recording, position}: {title:string; recording:string; position?:number}) {
  const [open,setOpen] = useState(false);
  const [message,setMessage] = useState('');
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  return <div className="mt-4 text-sm">
    <button type="button" className="text-[var(--text-secondary)] underline" onClick={() => setOpen(!open)}>Report a problem</button>
    {open && <form className="grid gap-2" onSubmit={async e => {
      e.preventDefault(); setBusy(true);
      try {
        await api.submitReport({title, recording, position, message});
        setMessage(''); setOpen(false); setStatus('Report sent to your admin.');
      } catch { setStatus('Could not send your report. Try again.'); }
      finally { setBusy(false); }
    }}>
      <label>What happened?<textarea required maxLength={2000} className="block w-full" value={message} onChange={e => setMessage(e.target.value)} /></label>
      <button disabled={busy || !message.trim()}>Send report</button>
    </form>}
    {status && <p role="status">{status}</p>}
  </div>;
}

export function Reports() {
  const [items,setItems] = useState<Awaited<ReturnType<typeof api.ownerReports>>>();
  const [error,setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api.ownerReports(controller.signal).then(setItems).catch(() => {
      if (!controller.signal.aborted) setError('Could not load reports.');
    });
    return () => controller.abort();
  }, []);
  return <section className="space-y-4"><h2 className="listening-title text-2xl">Listener reports</h2>
    {!items && !error && <p>Loading reports…</p>}
    {items?.length === 0 && <p>No open reports.</p>}
    {items?.map(item => <article key={item.id} className="space-y-2 rounded border p-3">
      <strong>{item.title}</strong><p className="whitespace-pre-wrap break-words">{item.message}</p>
      <small>{item.recording} · v{item.version} · {new Date(item.created_at).toLocaleString()}{item.position != null && ' · ' + Math.floor(item.position) + 's'}</small>
      <button className="block underline" onClick={async () => {
        try { await api.resolveReport(item.id); setItems(current => current?.filter(row => row.id !== item.id)); }
        catch { setError('Could not close report.'); }
      }}>Mark resolved</button>
    </article>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
