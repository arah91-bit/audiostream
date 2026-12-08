import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { GrabJob } from '@audiostream/shared';

function stale(error: unknown) {
  const failure = error as (NodeJS.ErrnoException & { stderr?: string }) | undefined;
  return failure?.code === 'ESTALE' || failure?.code === 'ENOTCONN' ||
    /stale file handle|transport endpoint is not connected/i.test(failure?.stderr ?? '');
}

async function offline() {
  const probe = process.env.AUDIOSTREAM_STORAGE_PROBE;
  if (!probe) return false;
  try {
    await stat(probe);
    return false;
  } catch (error) {
    if (stale(error) || (error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

export async function withLibraryStorage<T>(signal: AbortSignal, update: (patch: Partial<GrabJob>) => void,
  work: () => Promise<T>): Promise<T> {
  let wait = 1000;
  while (true) {
    signal.throwIfAborted();
    if (!await offline()) {
      try { return await work(); } catch (error) {
        if (!stale(error) && !await offline()) throw error;
      }
    }
    update({ status: 'processing', message: 'Waiting for library storage. Import will resume automatically…' });
    await delay(wait, undefined, { signal });
    wait = Math.min(wait * 2, 15000);
  }
}
