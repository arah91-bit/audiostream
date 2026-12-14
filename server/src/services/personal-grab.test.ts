import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PersonalProwlarr } from '../clients/personal-prowlarr.js';
import { openDatabase } from '../db/sqlite.js';
import { withLibraryStorage } from './library-storage.js';
import { checkLocalImportMounts } from './local-audio-files.js';
import { PersonalGrab, type PersonalDownloader } from './personal-grab.js';
import { StagedAudioPublisher } from './staged-audio-publisher.js';

vi.mock('./local-audio-files.js', () => ({ checkLocalImportMounts: vi.fn() }));

const settings = {
  personalProwlarrUrl: 'http://indexer.test', personalProwlarrApiKey: 'test-indexer',
  absUrl: 'http://abs.test', absLibraryId: 'books', absApiKey: 'test-owner',
};
const config = {
  remoteDirectory: '/remote', completedDirectory: '/mounted', stagingDirectory: '/staging',
  targetDirectory: '/target', absTargetDirectory: '/books',
};
const id = 'grab-test';
const stale = Object.assign(new Error('offline'), { code: 'Unknown system error -116', errno: -116 });
const update = vi.fn();
const find = vi.fn<PersonalDownloader['find']>();
const add = vi.fn<PersonalDownloader['add']>();
const inspect = vi.fn<PersonalDownloader['inspect']>();
const open = vi.fn<(signal: AbortSignal) => Promise<Response>>();
const mounts = vi.mocked(checkLocalImportMounts);
let db: ReturnType<typeof openDatabase>;
let personal: PersonalGrab;

beforeEach(() => {
  vi.stubEnv('AUDIOSTREAM_STORAGE_PROBE', '');
  db = openDatabase(':memory:');
  update.mockReset();
  mounts.mockReset().mockResolvedValue();
  find.mockReset().mockResolvedValue(null);
  add.mockReset().mockResolvedValue('confirmed-id');
  open.mockReset().mockResolvedValue(new Response('1'));
  inspect.mockReset().mockResolvedValue({ progress: 100, files: [{ bytes: 1, extension: '.mp3', open }] });
  vi.spyOn(PersonalProwlarr.prototype, 'search').mockResolvedValue([{
    guid: 'fixture', title: 'Author - Test Book (Narrator) [Unabridged]', protocol: 'torrent',
    indexerId: 1, categories: [{ id: 3030 }],
  }]);
  vi.spyOn(PersonalProwlarr.prototype, 'payload').mockResolvedValue('fixture-payload');
  const signal = new AbortController().signal;
  vi.spyOn(StagedAudioPublisher.prototype, 'acquire').mockImplementation((_key, plan, publishUpdate) =>
    withLibraryStorage(signal, publishUpdate, async () => {
      const recording = await plan();
      await (await recording.files[0].open(signal)).text();
      return 'library-item';
    }));
  personal = new PersonalGrab(db, () => settings, [
    { protocol: 'torrent', config, fields: [], create: () => ({ find, add, inspect }) },
  ]);
  db.prepare('INSERT INTO personal_grabs (job_id, scope, recording) VALUES (?, ?, ?)').run(id, personal.scope(), JSON.stringify({
    minutes: 10, year: '', abridged: false, graphicAudio: false,
    metadata: { title: 'Test Book', authors: ['Author'], narrators: ['Narrator'], language: null },
  }));
});

afterEach(async () => {
  await personal.close();
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(['mount', 'inspect', 'read'])('resumes the same download after storage loss during %s', async phase => {
  if (phase === 'mount') mounts.mockRejectedValueOnce(stale);
  if (phase === 'inspect') inspect.mockRejectedValueOnce(stale);
  if (phase === 'read') open.mockRejectedValueOnce(new Error('stream closed', { cause: stale }));
  const pending = personal.run(id, personal.scope(), update);
  expect(personal.run(id, personal.scope(), update)).toBe(pending);
  await expect(pending).resolves.toBe('library-item');
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'processing', message: expect.stringContaining('resume automatically') }));
  expect(PersonalProwlarr.prototype.search).toHaveBeenCalledOnce();
  expect(PersonalProwlarr.prototype.payload).toHaveBeenCalledOnce();
  expect(find).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledOnce();
  expect(inspect.mock.calls.map(([remote]) => remote)).toEqual(phase === 'mount' ? ['confirmed-id'] : ['confirmed-id', 'confirmed-id']);
  expect(db.prepare('SELECT remote_id, rejected_releases FROM personal_grabs').get()).toMatchObject({
    remote_id: 'confirmed-id', rejected_releases: '[]',
  });
});

it('never resubmits a previously registered torrent after a restart', async () => {
  db.prepare("UPDATE personal_grabs SET protocol='torrent', remote_id='existing'").run();
  inspect.mockRejectedValueOnce(stale);
  await expect(personal.run(id, personal.scope(), update)).resolves.toBe('library-item');
  expect(inspect.mock.calls).toEqual([['existing'], ['existing']]);
  expect(find).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
  expect(PersonalProwlarr.prototype.search).not.toHaveBeenCalled();
});

it('does not convert a rejected path into a retry', async () => {
  open.mockRejectedValueOnce(Object.assign(new Error('linked file'), { code: 'ELOOP' }));
  await expect(personal.run(id, personal.scope(), update)).rejects.toThrow('linked file');
  expect(inspect).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
});
