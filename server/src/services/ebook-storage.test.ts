import { afterEach, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { checkDownloadMount } from './download-mount.js';
import { readWithRecovery } from './ebook-storage.js';
afterEach(() => vi.unstubAllEnvs());

it('detects an empty backing directory under a lost mount without blocking other sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lost-mount-'));
  try {
    vi.stubEnv('AUDIOSTREAM_DOWNLOAD_MOUNT', root);
    await expect(checkDownloadMount(root)).rejects.toMatchObject({code: 'ENOTCONN'});
    await expect(checkDownloadMount(tmpdir())).resolves.toBeUndefined();
  } finally {
    await rmdir(root);
  }
  await expect(checkDownloadMount(root)).rejects.toMatchObject({code: 'ENOTCONN'});
});
it('cancels a pending read and leaves permission and validation errors visible', async () => {
  const controller = new AbortController();
  const read = vi.fn().mockRejectedValue({code: 'ESTALE'});
  await expect(readWithRecovery(controller.signal, read, () => controller.abort())).rejects.toMatchObject({name: 'AbortError'});
  expect(read).toHaveBeenCalledOnce();
  for (const error of [{code:'EACCES'}, new Error('Unsafe ebook directory')]) {
    const hardFail = vi.fn().mockRejectedValue(error);
    await expect(readWithRecovery(new AbortController().signal, hardFail)).rejects.toBe(error);
    expect(hardFail).toHaveBeenCalledOnce();
  }
});
