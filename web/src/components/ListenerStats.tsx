import { useEffect, useState } from 'react';
import { fetchForListener, iosListener } from '../androidListener';

const endpoint = '/api/listener/stats';

interface Stats {
  seconds: number;
  completed: number;
  readingSeconds: number;
  todaySeconds: number;
  goalMinutes: number;
}

interface ReadingInterval {
  end: number;
  seconds: number;
}

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (!minutes && seconds > 0) return '<1m';
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm';
}

async function send(listener: string, body: object) {
  const response = await fetchForListener(endpoint, {
    method: 'POST', credentials: 'include', keepalive: true,
    headers: { 'x-audiostream-listener': listener, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Unable to update activity');
}

const key = (listener: string) => 'audiostream:offline:reading-time:' + listener;

function pending(listener: string): ReadingInterval[] {
  try {
    const value = iosListener ? iosListener.readOfflineValue(key(listener)) : localStorage.getItem(key(listener));
    const events = JSON.parse(value ?? '[]');
    if (Array.isArray(events)) return events.filter(event => Number.isSafeInteger(event?.end)
      && Number.isFinite(event?.seconds) && event.seconds > 0 && event.seconds <= 30);
  } catch { /* Storage can be unavailable in a private window. */ }
  return [];
}

function save(listener: string, events: ReadingInterval[]) {
  const value = JSON.stringify(events.slice(-10000));
  try {
    if (iosListener) iosListener.writeOfflineValue(key(listener), value);
    else localStorage.setItem(key(listener), value);
  } catch { /* Keep the reader usable when the device is full. */ }
}

async function flush(listener: string) {
  let events = pending(listener);
  while (events.length) {
    const batch = events.slice(0, 128);
    await send(listener, { intervals: batch });
    const sent = new Set(batch.map(event => event.end));
    events = pending(listener).filter(event => !sent.has(event.end));
    save(listener, events);
    if (batch.length < 128) break;
  }
}

// Record visible time in short intervals. A seek or page change never adds time.
// Stop counting an unattended page after two minutes without interaction.
export function useReadingTime(listener: string, active: boolean, advancing: boolean) {
  useEffect(() => {
    if (!active) return;
    let visible = !document.hidden;
    let last = Date.now();
    let interacted = last;
    const sync = () => void flush(listener).catch(() => { /* retry on reconnect */ });
    function tick() {
      const now = Date.now();
      const seconds = ((advancing ? now : Math.min(now, interacted + 120_000)) - last) / 1000;
      last = now;
      if (visible && seconds >= 0.1 && seconds <= 30) {
        save(listener, [...pending(listener), { end: now, seconds }]);
        sync();
      }
    }
    function interact() {
      const now = Date.now();
      if (!advancing && now > interacted + 120_000) {
        tick();
        last = now;
      }
      interacted = now;
    }
    function visibility() {
      tick();
      visible = !document.hidden;
      interacted = last;
    }
    sync();
    const interval = window.setInterval(tick, 25_000);
    const actions = ['pointerdown', 'keydown', 'wheel', 'touchmove'];
    for (const type of actions) window.addEventListener(type, interact, { passive: true });
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.clearInterval(interval);
      for (const type of actions) window.removeEventListener(type, interact);
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', visibility);
      tick();
    };
  }, [listener, active, advancing]);
}

export function ListenerStats({ listenerId, focusGoal, onFocused }: {
  listenerId: string; focusGoal?: boolean; onFocused?: () => void;
}) {
  const [stats, setStats] = useState<Stats>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const update = async () => {
      await flush(listenerId);
      const today = new Date();
      const dayStart = today.setHours(0, 0, 0, 0);
      const dayEnd = today.setDate(today.getDate() + 1);
      const response = await fetchForListener(endpoint + '?dayStart=' + dayStart + '&dayEnd=' + dayEnd, {
        signal: controller.signal, credentials: 'include', headers: { 'x-audiostream-listener': listenerId },
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!controller.signal.aborted) {
        setStats(result);
        setError('');
      }
    };
    const load = () => void update().catch(() => {
      if (!controller.signal.aborted) setError('Reconnect to see your activity.');
    });
    load();
    window.addEventListener('online', load);
    return () => { controller.abort(); window.removeEventListener('online', load); };
  }, [listenerId]);

  async function changeGoal(goalMinutes: number) {
    if (!stats) return;
    setSaving(true);
    try {
      await send(listenerId, { goalMinutes });
      setStats({ ...stats, goalMinutes });
      setError('');
    } catch {
      setError('Could not save the goal. Try again when connected.');
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    if (!focusGoal || !stats) return;
    document.getElementById('daily-goal')?.focus();
    onFocused?.();
  }, [focusGoal, stats, onFocused]);
  if (!stats && !error) return null;
  return (
    <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
      <h2 className="section-title">Your activity</h2>
      {stats && <>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(4.5rem,100%),1fr))] gap-2">
          {[
            ['Listening', duration(stats.seconds)], ['Reading', duration(stats.readingSeconds)],
            ['Audio finished', String(stats.completed)],
          ].map(([label, value]) => <div key={label} className="flex flex-col-reverse">
            <dt className="text-xs text-[var(--text-secondary)]">{label}</dt>
            <dd className="font-semibold tabular-nums">{value}</dd>
          </div>)}
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div>
            <strong>{duration(stats.todaySeconds)} today</strong>
            <p className="text-xs text-[var(--text-secondary)]">Reading and listening</p>
          </div>
          <label className="flex flex-wrap items-center gap-2 text-xs">Daily goal
            <select id="daily-goal" value={stats.goalMinutes} disabled={saving} onChange={event => void changeGoal(Number(event.target.value))}
              className="min-h-11 max-w-full p-2 rounded-lg bg-[var(--bg-surface-elevated)]">
              {[...new Set([0, 10, 15, 20, 30, 45, 60, 90, 120, stats.goalMinutes])].map(value =>
                <option key={value} value={value}>{value ? value + ' min' : 'Off'}</option>)}
            </select>
          </label>
        </div>
        {stats.goalMinutes > 0 && <progress aria-label="Daily goal progress" value={stats.todaySeconds}
          max={stats.goalMinutes * 60} className="block h-2 w-full accent-[var(--accent)]" />}
      </>}
      {error && <p role="status" className="text-sm text-[var(--text-secondary)]">{error}</p>}
    </section>
  );
}
