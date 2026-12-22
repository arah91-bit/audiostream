import type { ListenerLibrary } from '../clients/abs.js';

export interface ListeningChange {
  changedAt?: number;
  timeListened?: number;
  listening?: { changedAt: number; seconds: number }[];
}

export function validListening({ timeListened = 0, listening, changedAt }: ListeningChange): boolean {
  return Number.isFinite(timeListened) && timeListened >= 0 &&
    (listening === undefined || (changedAt !== undefined && Array.isArray(listening)
      && listening.every(event => event && Number.isSafeInteger(event.changedAt) && event.changedAt > 0
        && Number.isFinite(event.seconds) && event.seconds >= 0)));
}

// A newer position on another device can win without discarding listening
// activity. A retry reuses the original event timestamps for deduplication.
export async function saveListening(
  library: ListenerLibrary, token: string, item: string, change: ListeningChange, applied: boolean
) {
  if (!library.recordListening) return;
  if (change.listening?.length) {
    for (const event of change.listening) await library.recordListening(token, item, event.changedAt, event.seconds);
  } else if (!applied && change.changedAt && change.timeListened) {
    await library.recordListening(token, item, change.changedAt, change.timeListened);
  }
}
