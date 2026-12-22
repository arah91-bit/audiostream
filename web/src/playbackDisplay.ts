export const MAX_PLAYBACK_SPEED = 3.5;

export function bookSpeedKey(listenerId: string | undefined, libraryItemId: string) {
  return listenerId
    ? `audiostream:book-speed:${encodeURIComponent(listenerId)}:${encodeURIComponent(libraryItemId)}`
    : null;
}

export function readBookSpeed(key: string | null): number | null {
  if (!key) return null;
  try {
    const value = Number(localStorage.getItem(key));
    return value >= 0.5 && value <= MAX_PLAYBACK_SPEED ? value : null;
  } catch {
    return null;
  }
}

export function listenedPercent(position: number, duration: number) {
  return duration > 0 ? Math.min(100, Math.max(0, Math.floor(position / duration * 100))) : 0;
}

export function remainingTime(position: number, duration: number, speed: number) {
  const seconds = Math.max(0, duration - position) / speed;
  if (seconds > 0 && seconds < 60) return 'Under 1m left';
  const minutes = Math.ceil(seconds / 60);
  return (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + (minutes % 60) + 'm left';
}
