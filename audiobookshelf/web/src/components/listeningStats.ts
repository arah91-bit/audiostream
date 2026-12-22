import { useEffect, useState } from 'react';

export function listeningDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function activeListeningStreak(days: Record<string, number>, now = new Date()): number {
  const day = new Date(now);
  if (!(days[listeningDateKey(day)] > 0)) day.setDate(day.getDate() - 1);

  let streak = 0;
  while (days[listeningDateKey(day)] > 0) {
    streak += 1;
    day.setDate(day.getDate() - 1);
  }
  return streak;
}

type StatsRequest<T> =
  | { status: 'loading' | 'offline' | 'error' }
  | { status: 'ready'; data: T };

export function useStatsRequest<T>(
  load: (signal: AbortSignal) => Promise<T>,
  isOnline: boolean
): StatsRequest<T> {
  const [result, setResult] = useState<StatsRequest<T>>({ status: 'loading' });

  useEffect(() => {
    if (!isOnline) return;
    const request = new AbortController();
    setResult({ status: 'loading' });
    load(request.signal).then(
      (data) => {
        if (!request.signal.aborted) setResult({ status: 'ready', data });
      },
      () => {
        if (!request.signal.aborted) setResult({ status: 'error' });
      }
    );
    return () => request.abort();
  }, [load, isOnline]);

  return isOnline ? result : { status: 'offline' };
}
