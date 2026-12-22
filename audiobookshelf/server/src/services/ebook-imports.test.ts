import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { AbsClient } from '../clients/abs.js';
import { openDatabase } from '../db/sqlite.js';
import { verifyAlignment } from './ebook-alignment.js';
import type { EbookFile } from './ebook-files.js';
import { EbookImports } from './ebook-imports.js';
import { searchEbookCatalog } from './ebook-sources.js';
import { recordingRevision } from './passage-map.js';

vi.mock('./ebook-alignment.js', () => ({ verifyAlignment: vi.fn() }));
vi.mock('./ebook-sources.js', () => ({ searchEbookCatalog: vi.fn() }));

const edition: Edition = {
  primaryAsin: 'B012345678', asins: ['B012345678'], title: 'Test Book', narrators: [],
  isGraphicAudio: false, isUnabridged: true, isUsaRegion: true, releaseDate: null,
  minutes: 45, partCount: 1, coverUrl: null, libraryItemId: 'audio',
};
const book: CatalogBook = {
  id: 'book', title: edition.title, subtitle: null, authors: ['One Writer'], series: [],
  summary: null, coverUrl: null, inLibrary: true, libraryItemId: 'audio',
  defaultEdition: edition, editions: [edition],
};
const file: EbookFile = {
  format: 'epub', revision: 'v1', bytes: Buffer.from('epub'),
  chapters: [{ title: 'Chapter', paragraphs: ['word '.repeat(1000)] }],
};
const manifest = (id = 'audio', size = 123) => ({
  id, libraryId: 'library', trackSizes: [size],
  session: { libraryItemId: id, duration: 1000, tracks: [{ ino: 'track', startOffset: 0, duration: 1000 }] },
}) as Awaited<ReturnType<AbsClient['getAudioManifest']>>;
const audioRevision = recordingRevision(manifest().session, manifest().trackSizes);
const anchors = [100, 500, 900].map(time => ({ time, word: time }));
const verify = vi.mocked(verifyAlignment);
const catalog = vi.mocked(searchEbookCatalog);
const find = vi.fn<import('./ebook-indexers.js').EbookIndexers['find']>();
const getAudioManifest = vi.fn<AbsClient['getAudioManifest']>();
let db: ReturnType<typeof openDatabase>;
let imports: EbookImports;
let settings: Record<string, string>;
const maps = () => db.prepare('SELECT * FROM passage_maps ORDER BY item_id').all();

beforeEach(() => {
  db = openDatabase(':memory:');
  settings = { passageSyncMode: 'fine', absLibraryId: 'library', speechUrl: 'http://speech.test', absApiKey: 'owner' };
  const abs = new AbsClient('http://abs.test', 'library');
  abs.getAudioManifest = getAudioManifest.mockReset().mockImplementation(async (_token, id) => manifest(id));
  vi.spyOn(abs, 'fetchAttachedEbook').mockResolvedValue(null);
  vi.spyOn(abs, 'findItemByAsinOrTitle').mockResolvedValue(null);
  find.mockReset().mockResolvedValue({ file, source: 'test' });
  catalog.mockReset().mockResolvedValue({ file, needsReview: false });
  verify.mockReset().mockResolvedValue(anchors);
  imports = new EbookImports(db, abs, [{ name: 'test', searchUrl: 'http://test' }], { find, close: vi.fn() }, () => settings);
});
afterEach(async () => {
  await imports.close();
  db.close();
  vi.restoreAllMocks();
});

it('publishes immediately, then serially verifies each listener’s own EPUB without writing progress', async () => {
  let finish!: () => void;
  verify.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(anchors); }));
  imports.start('first', 'first-token', book, edition);
  imports.start('next', 'next-token', book, { ...edition, libraryItemId: 'other' });
  await setImmediate();
  expect(imports.list('first', 'first-token')[0].status).toBe('ready');
  expect(imports.list('next', 'next-token')[0].status).toBe('ready');
  expect(maps()).toEqual([]);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(verify.mock.calls[0][3].chapters).toEqual(file.chapters);
  finish();
  await setImmediate();
  expect(verify.mock.calls.map(call => call[1].absApiKey)).toEqual(['first-token', 'next-token']);
  expect(getAudioManifest.mock.calls.map(([token]) => token)).toEqual(['first-token', 'next-token', 'first-token', 'next-token']);
  expect(maps()).toEqual(['audio', 'other'].map(item_id => ({
    item_id, ebook_revision: 'v1', audio_revision: audioRevision, anchors_json: JSON.stringify(anchors),
  })));
  expect(db.prepare('SELECT * FROM passage_positions').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM playback_changes').all()).toEqual([]);
});

it('aligns when an audiobook arrives later, once for the selected edition', async () => {
  imports.start('user', 'listener', book, { ...edition, libraryItemId: null });
  await setImmediate();
  expect(verify).not.toHaveBeenCalled();
  imports.attached('user', 'listener', book.id, edition.primaryAsin, 'audio');
  imports.attached('user', 'listener', book.id, edition.primaryAsin, 'audio');
  await setImmediate();
  expect(verify).toHaveBeenCalledOnce();
  expect(maps()).toHaveLength(1);
});

it.each([{ passageSyncMode: 'coarse' }, { speechUrl: '' }, { webReaderEnabled: 'false' }])(
  'skips automatic speech work with %j', async changes => {
    Object.assign(settings, changes);
    imports.start('user', 'listener', book, edition);
    await setImmediate();
    expect(imports.list('user', 'listener')[0].status).toBe('ready');
    expect(getAudioManifest).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  },
);

it('leaves an existing recording map intact without sampling', async () => {
  db.prepare("INSERT INTO passage_maps VALUES ('audio', 'v1', ?, '[]')").run(audioRevision);
  imports.start('user', 'listener', book, edition);
  await setImmediate();
  expect(verify).not.toHaveBeenCalled();
  expect(maps()[0].anchors_json).toBe('[]');
});

it('discards results if the audio changes during verification', async () => {
  getAudioManifest.mockResolvedValueOnce(manifest()).mockResolvedValueOnce(manifest('audio', 456));
  imports.start('user', 'listener', book, edition);
  await setImmediate();
  expect(verify).toHaveBeenCalledOnce();
  expect(maps()).toEqual([]);
});

it('stores only the current pair when an import moves to a different recording', async () => {
  verify.mockImplementationOnce(async () => {
    imports.attached('user', 'listener', book.id, edition.primaryAsin, 'replacement');
    return anchors;
  });
  imports.start('user', 'listener', book, edition);
  await setImmediate();
  expect(verify).toHaveBeenCalledTimes(2);
  expect(maps().map(row => row.item_id)).toEqual(['replacement']);
});

it('never uses the owner credential for missing listener access or the wrong library', async () => {
  imports.start('first', '', book, edition);
  getAudioManifest.mockResolvedValueOnce({ ...manifest(), libraryId: 'other' });
  imports.start('second', 'listener', book, edition);
  await setImmediate();
  expect(getAudioManifest.mock.calls.map(([token]) => token)).toEqual(['listener']);
  expect(verify).not.toHaveBeenCalled();
  expect(maps()).toEqual([]);
});

it('skips weak matches and service failures without stopping later jobs', async () => {
  verify.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  for (const id of ['first', 'second', 'third']) {
    imports.start('user', 'listener', { ...book, id }, { ...edition, libraryItemId: id });
  }
  await setImmediate();
  expect(imports.list('user', 'listener').map(item => item.status)).toEqual(['ready', 'ready', 'ready']);
  expect(maps().map(row => row.item_id)).toEqual(['third']);
});

it('aborts in-flight speech and skips queued work during shutdown', async () => {
  verify.mockImplementationOnce((_abs, _settings, _manifest, _file, signal) =>
    new Promise(resolve => signal!.addEventListener('abort', () => resolve(anchors), { once: true })));
  imports.start('first', 'first-token', book, edition);
  imports.start('next', 'next-token', book, { ...edition, libraryItemId: 'other' });
  await setImmediate();
  await imports.close();
  expect(verify).toHaveBeenCalledOnce();
  expect(maps()).toEqual([]);
});

it.each([true, false])('corrects reversed metadata for both searches only if manifest evidence is available (%s)', async available => {
  const selected = { ...edition, narrators: ['Real Author'] };
  settings.passageSyncMode = 'coarse';
  if (available) getAudioManifest.mockResolvedValueOnce({ ...manifest(), path: '/private/Real Author/Test Book' });
  else getAudioManifest.mockRejectedValueOnce(new Error('unavailable'));
  find.mockResolvedValueOnce(undefined);
  imports.start('user', 'listener', book, selected);
  await setImmediate();
  expect(getAudioManifest).toHaveBeenCalledWith('listener', 'audio', expect.any(AbortSignal));
  const expected = available ? ['Real Author'] : book.authors;
  expect(find.mock.calls[0][0].authors).toEqual(expected);
  expect(catalog.mock.calls[0][1].authors).toEqual(expected);
  expect(JSON.stringify(find.mock.calls)).not.toContain('/private');
  expect(imports.list('user', 'listener')[0].book.authors).toEqual(book.authors);
});

it('uses a confirmed series folder title only for searches, including when the narrator is missing', async () => {
  const numbered = { ...book, title: 'Culture Book 1', series: [{ title: 'Culture', seq: '1' }] };
  getAudioManifest.mockResolvedValueOnce({ ...manifest(), path: '/private/Vol 1 - 1987 - Consider Phlebas' });
  imports.start('user', 'listener', numbered, edition);
  await setImmediate();
  expect(find.mock.calls[0][0].title).toBe('Consider Phlebas');
  expect(imports.list('user', 'listener')[0].book.title).toBe('Culture Book 1');
});

it('keeps uncertain candidates private until publication and reuses the verified speech map', async () => {
  let publish!: () => void;
  const allowed = new Promise<void>(resolve => { publish = resolve; });
  find.mockImplementationOnce(async (_book, _edition, proof) => {
    if (!await proof?.verify(file)) return;
    await allowed;
    return { file, source: 'uncertain' };
  });
  imports.start('user', 'listener', book, edition);
  await setImmediate();
  expect(imports.list('user', 'listener')[0].status).toBe('searching');
  expect(verify).toHaveBeenCalledOnce();
  expect(verify.mock.calls[0][1].absApiKey).toBe('listener');
  expect(imports.asset('user', book.id)).toBeUndefined();
  expect(maps()).toEqual([]);
  publish();
  await setImmediate();
  expect(imports.list('user', 'listener')[0].asset?.source).toBe('uncertain');
  expect(verify).toHaveBeenCalledOnce();
  expect(maps()).toEqual([{
    item_id: 'audio', ebook_revision: 'v1', audio_revision: audioRevision, anchors_json: JSON.stringify(anchors),
  }]);
});

it.each(['weak', 'changed', 'offline'])('declines a candidate with %s speech proof', async reason => {
  if (reason === 'weak') verify.mockResolvedValueOnce(anchors.slice(0, 2));
  if (reason === 'offline') verify.mockRejectedValueOnce(new Error('offline'));
  if (reason === 'changed') getAudioManifest.mockResolvedValueOnce(manifest()).mockResolvedValueOnce(manifest('audio', 555));
  find.mockImplementationOnce(async (_book, _edition, proof) =>
    await proof?.verify(file) ? { file, source: 'uncertain' } : undefined);
  catalog.mockResolvedValueOnce({ needsReview: true });
  imports.start('user', 'listener', book, edition);
  await setImmediate();
  expect(verify).toHaveBeenCalledOnce();
  expect(imports.list('user', 'listener')[0].status).toBe('needs-review');
  expect(maps()).toEqual([]);
});

it('isolates proof jobs by listener and item, and omits proof for unpaired or disabled imports', async () => {
  imports.start('first', 'one-token', book, edition);
  imports.start('second', 'two-token', book, edition);
  imports.start('first', 'one-token', { ...book, id: 'another' }, { ...edition, libraryItemId: 'other' });
  await setImmediate();
  const keys = find.mock.calls.map(call => call[2]?.key);
  expect(new Set(keys).size).toBe(3);
  expect(keys.every(key => key && !key.includes('token'))).toBe(true);
  imports.start('third', 'three-token', book, { ...edition, libraryItemId: null });
  await setImmediate();
  settings.speechUrl = '';
  imports.start('fourth', 'four-token', book, edition);
  await setImmediate();
  expect(find.mock.calls.slice(3).map(call => call[2])).toEqual([undefined, undefined]);
});

it('queues uncertain candidates behind active post-publication speech work', async () => {
  let finish!: () => void;
  verify.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(anchors); }));
  find.mockResolvedValueOnce({ file, source: 'exact' }).mockImplementationOnce(async (_book, _edition, proof) =>
    await proof?.verify(file) ? { file, source: 'uncertain' } : undefined);
  imports.start('first', 'one', book, edition);
  await setImmediate();
  imports.start('second', 'two', book, { ...edition, libraryItemId: 'other' });
  await setImmediate();
  expect(verify).toHaveBeenCalledOnce();
  expect(imports.list('first', 'one')[0].status).toBe('ready');
  expect(imports.list('second', 'two')[0].status).toBe('searching');
  finish();
  await setImmediate();
  expect(verify).toHaveBeenCalledTimes(2);
  expect(imports.list('second', 'two')[0].status).toBe('ready');
  expect(maps()).toHaveLength(2);
});
