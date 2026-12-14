import { setTimeout as sleep } from 'node:timers/promises';
import { isStorageUnavailable } from './storage-errors.js';

// Only retry read-only filesystem work. Always discard the failed handle and
// resolve the original path on the next attempt. Never rerun the downloader,
// catalog selection, validation, or publication here.
export async function readWithRecovery<T>(signal: AbortSignal, read: () => Promise<T>, onWait?: () => void) {
  let delay = 200;
  let stale = false;
  const started = Date.now();
  for (;;) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
      if (isStorageUnavailable(error)) stale = true;
      // The mountpoint may briefly appear empty while bindfs is restarting.
      // A genuinely missing completed file should still try the next listing.
      else if (!missing || Date.now() - started >= (stale ? 60_000 : 8_000)) throw error;
      if (delay === 200) onWait?.();
      await sleep(delay, undefined, { signal });
      delay = Math.min(delay * 2, 5000);
    }
  }
}
