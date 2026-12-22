import { expect, it } from 'vitest';
import { isStorageUnavailable } from './storage-errors.js';

it.each([
  { code: 'ESTALE' }, { code: 'ENOTCONN' }, { code: 'EIO' },
  { code: 'Unknown system error -116', errno: -116 }, { code: 'Unknown system error -116' },
  { errno: -116 }, { errno: -107 }, { errno: -5 },
  { stderr: 'ffprobe: /media/file: Stale file handle\n' },
  { stderr: Buffer.from('Input/output error\n') },
  { code: 1, stderr: 'mv: Transport endpoint is not connected' },
  new Error('download failed', { cause: new Error('reader closed', { cause: { errno: -116 } }) }),
  { code: 'ERR_STREAM_PREMATURE_CLOSE', cause: { code: 'ENOTCONN' } },
  new AggregateError([{ errno: -5 }, { code: 'ESTALE' }]),
])('recognizes temporary storage loss in %j', error => {
  expect(isStorageUnavailable(error)).toBe(true);
});

it.each([
  { code: 'EACCES' }, { code: 'ENOENT' }, { code: 'ELOOP' }, { code: 'EPERM' }, { code: 'ENOTDIR' },
  { code: 'ENOSPC' }, { code: 'EXDEV' }, { code: 'ECONNRESET' }, { code: 5 }, { errno: -2 },
  { code: 'ENOENT', stderr: 'Stale file handle' }, { code: 'ABORT_ERR', cause: { code: 'EIO' } },
  { code: 'ERR_STREAM_PREMATURE_CLOSE' }, { stderr: 'opening /Stale file handle: Permission denied' },
  new Error('The path /Stale file handle could not be opened.'), new Error('symlink outside mount'),
  new AggregateError([{ code: 'ESTALE' }, { code: 'EACCES' }]), null, undefined, 'EIO',
])('keeps non-storage errors visible in %j', error => {
  expect(isStorageUnavailable(error)).toBe(false);
});

it('handles cyclic causes', () => {
  const failure = new Error('failure');
  failure.cause = failure;
  expect(isStorageUnavailable(failure)).toBe(false);
});
