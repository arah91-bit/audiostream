import { expect, it, vi } from 'vitest';
import { withLibraryStorage } from './library-storage.js';

it('reopens the import after ESTALE and leaves unrelated transfer failures visible', async () => {
  const work = vi.fn().mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'ESTALE' }))
    .mockResolvedValueOnce('verified item');
  const update = vi.fn();
  const signal = new AbortController().signal;
  await expect(withLibraryStorage(signal, update, work)).resolves.toBe('verified item');
  expect(work).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'processing' }));
  const failed = vi.fn().mockRejectedValue(Object.assign(new Error('file missing'), { code: 'ENOENT' }));
  await expect(withLibraryStorage(signal, update, failed)).rejects.toThrow('file missing');
  expect(failed).toHaveBeenCalledTimes(1);
});
