import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalSabnzbd } from '../clients/local-sabnzbd.js';
import { checkDownloadMount } from './download-mount.js';
import { withLibraryStorage } from './library-storage.js';
import { checkLocalImportMounts, localAudioFiles, type LocalAudioMapping } from './local-audio-files.js';
import { createSabnzbdAdapter } from './sabnzbd-acquisition.js';
import { isStorageUnavailable } from './storage-errors.js';

vi.mock('./download-mount.js', () => ({ checkDownloadMount: vi.fn() }));
const probe = vi.mocked(checkDownloadMount);
const disconnected = Object.assign(new Error('offline'), { code: 'ENOTCONN' });
const signal = new AbortController().signal;
const tracks = [{ remotePath: '/remote/track.mp3', bytes: 5 }];
let mapping: LocalAudioMapping;

beforeEach(async () => {
  vi.stubEnv('AUDIOSTREAM_STORAGE_PROBE', '');
  probe.mockReset().mockResolvedValue();
  mapping = { remoteDirectory: '/remote', completedDirectory: await mkdtemp(join(tmpdir(), 'audio-mount-')) };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(mapping.completedDirectory, { recursive: true, force: true });
});

it('reopens the same audio track if its mount disappears between the probe and open', async () => {
  const [track] = await localAudioFiles(mapping, tracks);
  probe.mockClear().mockResolvedValueOnce().mockImplementationOnce(async () => {
    // The first open saw an empty mountpoint. Restore the file for the retry.
    await writeFile(join(mapping.completedDirectory, 'track.mp3'), 'audio');
    throw disconnected;
  });
  const update = vi.fn();
  const open = vi.fn(() => track.open(signal));
  const result = await withLibraryStorage(signal, update, open);
  expect(await result.text()).toBe('audio');
  expect(open).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledOnce();
  expect(probe.mock.calls).toEqual(Array(3).fill([mapping.completedDirectory]));
});

it('retains ENOENT when the second probe confirms a healthy mount', async () => {
  const [track] = await localAudioFiles(mapping, tracks);
  probe.mockClear();
  await expect(track.open(signal)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(probe).toHaveBeenCalledTimes(2);
});

it('never retries linked files or probes a cancelled read', async () => {
  const [track] = await localAudioFiles(mapping, tracks);
  await writeFile(join(mapping.completedDirectory, 'other.mp3'), 'audio');
  await symlink('other.mp3', join(mapping.completedDirectory, 'track.mp3'));
  probe.mockClear();
  await expect(track.open(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(probe).not.toHaveBeenCalled();
  await expect(track.open(signal)).rejects.toThrow('escaped the completed mount');
  expect(probe).toHaveBeenCalledOnce();
});

it('distinguishes a missing download root from an unrelated missing staging directory', async () => {
  const config = { ...mapping, stagingDirectory: tmpdir(), targetDirectory: tmpdir(), absTargetDirectory: '/books' };
  probe.mockResolvedValueOnce().mockRejectedValueOnce(disconnected);
  await expect(checkLocalImportMounts({ ...config, completedDirectory: join(mapping.completedDirectory, 'lost') }))
    .rejects.toBe(disconnected);
  probe.mockClear();
  await expect(checkLocalImportMounts({ ...config, stagingDirectory: join(mapping.completedDirectory, 'missing') }))
    .rejects.toMatchObject({ code: 'ENOENT' });
  expect(probe).toHaveBeenCalledOnce();
});

it.each([true, false])('classifies a missing SABnzbd directory by the second mount probe (offline %s)', async offline => {
  vi.spyOn(LocalSabnzbd.prototype, 'inspect').mockResolvedValue({ progress: 100, storage: '/remote/missing' });
  if (offline) probe.mockResolvedValueOnce().mockRejectedValueOnce(disconnected);
  const sab = createSabnzbdAdapter({ sabnzbdUrl: 'http://sab.test', sabnzbdApiKey: 'test' }, mapping, signal);
  const error = await sab.inspect('fixture').catch(cause => cause);
  expect(error).toBeInstanceOf(Error);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(isStorageUnavailable(error)).toBe(offline);
});
