import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogBook, Edition } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { PersonalProwlarr } from '../clients/personal-prowlarr.js';
import * as qb from '../clients/local-qbittorrent.js';
import * as releases from './ebook-releases.js';
import * as collections from './ebook-collections.js';
import * as files from './ebook-files.js';
import { completedEbook, ebookMatch } from './ebook-releases.js';
import { EbookIndexers } from './ebook-indexers.js';
import { diverseEbookChoices } from './ebook-ranking.js';

const book = { title: 'Pride and Prejudice', authors: ['Jane Austen'] } as CatalogBook;
const edition = { language: 'English' } as Edition;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('requires author and title, excludes translations, volume mismatches and packs', () => {
  const match = ebookMatch(book, edition);
  expect(match.release('Pride and Prejudice by Jane Austen [ENG / EPUB MOBI]')).toEqual({ format: 'epub', labeled: true });
  expect(match.release('Jane Austen - Pride and Prejudice.epub')).toEqual({ format: 'epub', labeled: false });
  expect(match.release('Jane.Austen.-.Pride.and.Prejudice.A.Novel.2024.RETAIL.EPUB.eBook-CTO-xpost')).toEqual({ format: 'epub', labeled: false });
  for (const label of ['Pride and Prejudice by Jane Austen [FRENCH / EPUB]', 'Pride and Prejudice EPUB',
    'Jane Austen - Pride and Prejudice Part 2 EPUB', 'Jane Austen - Pride and Prejudice collection EPUB',
    'Jane Austen - Pride and Prejudice MP3', 'Someone Else - Pride and Prejudice EPUB']) {
    expect(match.release(label)).toBeUndefined();
  }
});

it.each(['usenet', 'torrent'])('imports a completed %s release with no browser and keeps duplicate requests together', async protocol => {
  const db = openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'ebook-indexers-'));
  const mapping = { remoteDirectory: '/downloads', completedDirectory: dir };
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  writeFileSync(join(dir, 'book.pdf'), bytes);
  let submitted = 0;
  let retry = false;
  const hash = 'a'.repeat(40);
  const settings: Record<string,string> = protocol === 'usenet'
    ? { personalProwlarrUrl: 'http://index.test', personalProwlarrApiKey: 'test', sabnzbdUrl: 'http://sab.test', sabnzbdApiKey: 'test' }
    : { publicProwlarrUrl: 'http://index.test', publicProwlarrApiKey: 'test', publicProwlarrIndexerIds: '4', qBittorrentUrl: 'http://qb.test' };
  const source = new EbookIndexers(db, () => settings, {
    [protocol === 'usenet' ? 'sabnzbdImport' : 'personalTorrentImport']: mapping,
  } as unknown as AppConfig);
  let tag = '';
  const http = vi.fn(async (url: URL, init: RequestInit) => {
    const p = url.pathname;
    if (p === '/api/v1/indexer') return Response.json([{ enable: true, id: 4, protocol, privacy: 'public' }]);
    if (p === '/api/v1/search') {
      expect(url.searchParams.get('categories')).toBe('7020');
      expect(url.searchParams.getAll('indexerIds')).toEqual(['4']);
      const first = { indexerId: 4, title: 'Pride and Prejudice by Jane Austen [ENG / PDF]', size: bytes.length,
        protocol, seeders: 20, infoHash: hash, guid: 'g', downloadUrl: '/4/download', categories: [{ id: 7020 }] };
      return Response.json(retry ? [
        { ...first, guid: 'other', infoHash: 'b'.repeat(40), title: 'Pride and Prejudice by Jane Austen [ENG / EPUB]' },
        first,
      ] : [first]);
    }
    if (p === '/4/download') return new Response('<nzb/>');
    if (p === '/api') {
      if (init.body) {
        submitted++;
        tag = String((init.body as FormData).get('nzbname'));
        return Response.json({ status: true, nzo_ids: ['job'] });
      }
      const mode = url.searchParams.get('mode')!;
      return Response.json({ [mode]: { slots: submitted ? [{ status: 'Completed', name: tag, nzo_id: 'job', storage: '/downloads/book.pdf' }] : [] } });
    }
    if (p.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'Set-Cookie': 'SID=abc' } });
    if (p.endsWith('/add')) {
      submitted++;
      tag = String((init.body as FormData).get('tags'));
      expect((init.body as FormData).get('urls')).toBe('magnet:?xt=urn:btih:' + hash);
      return new Response('Ok.');
    }
    if (p.endsWith('/info')) return Response.json(submitted && (!url.searchParams.has('tag') || url.searchParams.get('tag') === tag) ? [{ hash, tags: tag, state: 'uploading', progress: 1,
      save_path: '/downloads', content_path: '/downloads/book.pdf' }] : []);
    if (p.endsWith('/files')) return Response.json([{ name: 'book.pdf', progress: 1 }]);
    throw new Error('Unexpected request');
  });
  vi.stubGlobal('fetch', http);
  try {
    const first = source.find(book, edition);
    expect(source.find(book, edition)).toBe(first);
    expect((await first)?.file.format).toBe('pdf');
    expect(submitted).toBe(1);
    // A new higher ranked listing must not trigger a duplicate grab on retry.
    retry = true;
    expect((await source.find(book, edition))?.file.format).toBe('pdf');
    expect(submitted).toBe(1);
    db.prepare('INSERT INTO excluded_search_sources VALUES (?,0)').run(protocol === 'torrent' ? 'public' : 'personal');
    http.mockClear();
    expect(await source.find(book, edition)).toBeUndefined();
    expect(http).not.toHaveBeenCalled();
    symlinkSync(join(dir, 'book.pdf'), join(dir, 'link.pdf'));
    await expect(completedEbook(mapping, '/downloads/link.pdf', 'pdf', new AbortController().signal)).rejects.toThrow();
    await expect(completedEbook(mapping, '/outside/book.pdf', 'pdf', new AbortController().signal)).rejects.toThrow();
  } finally {
    source.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});

it('can read a single EPUB next to an expanded copy with hundreds of images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ebook-images-'));
  try {
    const mapping = {remoteDirectory:'/downloads', completedDirectory:dir};
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(dir,'title'));
    for (let i=0; i<235; i++) writeFileSync(join(dir,'title',i+'.jpg'),'');
    writeFileSync(join(dir,'title','book.epub'),'bytes');
    const read = () => completedEbook(mapping,'/downloads/title','epub',new AbortController().signal);
    await expect(read()).resolves.toEqual(Buffer.from('bytes'));
    writeFileSync(join(dir,'title','other.epub'),'bytes');
    await expect(read()).rejects.toThrow('exactly one');
  } finally { rmSync(dir,{recursive:true}); }
});

function localSearch() {
  const db = openDatabase(':memory:');
  const config = { personalTorrentImport: { remoteDirectory: '/downloads', completedDirectory: tmpdir() } } as AppConfig;
  const settings = () => ({ personalProwlarrUrl: 'http://index.test', personalProwlarrApiKey: 'test', qBittorrentUrl: 'http://qb.test' });
  const instance = (extractStory?: (file: files.EbookFile, title: string) => Promise<files.EbookFile | undefined>) =>
    new EbookIndexers(db, settings, config, { stagedSearch: true, extractStory });
  const release = (title: string, guid: string) => ({
    protocol: 'torrent' as const, title: title + ' by Jane Austen [ENG / EPUB]', indexerId: 1,
    guid, size: 1024, categories: [{ id: 7020 }],
  });
  const file: files.EbookFile = {
    format: 'epub', revision: 'test', bytes: Buffer.alloc(1), chapters: [], language: 'en',
  };
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')));
  const search = vi.spyOn(PersonalProwlarr.prototype, 'search').mockResolvedValue([release(book.title, 'primary')]);
  vi.spyOn(PersonalProwlarr.prototype, 'payload').mockResolvedValue('magnet');
  const add = vi.fn(async () => 'job');
  const find = vi.fn(async (): Promise<string | null> => null);
  vi.spyOn(qb, 'createQBittorrentAdapter').mockReturnValue({
    add, find, inspect: async () => ({ progress: 100, storage: '/downloads/book.epub' }),
  });
  // Ordinary listings represent distinct files. Mirror tests opt into
  // returning the same bytes for more than one downloader job.
  let next = 0;
  vi.spyOn(releases, 'completedEbook').mockImplementation(async () => Buffer.from([next++]));
  vi.spyOn(files, 'validateEbook').mockResolvedValue(file);
  return { db, file, instance, release, search, add, find };
}

it('shares a single downloader submission across distinct readers, while verifying each independently', async () => {
  const { db, instance, add } = localSearch();
  const first = instance(), second = instance();
  const alice = { key: 'alice', verify: vi.fn(async () => true) };
  const bob = { key: 'bob', verify: vi.fn(async () => true) };
  add.mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return 'job';
  });
  try {
    const found = await Promise.all([first.find(book, edition, alice), second.find(book, edition, bob)]);
    expect(found.map(r => r?.file.format)).toEqual(['epub', 'epub']);
    expect(add).toHaveBeenCalledOnce();
    expect(alice.verify).toHaveBeenCalledOnce();
    expect(bob.verify).toHaveBeenCalledOnce();
  } finally { db.close(); }
});

it('shares series listings across volumes without inheriting the first volume’s expired deadline', async () => {
  const { db, instance, search, release, add } = localSearch();
  const source = instance();
  const seriesSearch = { query: 'Collected novels', listings: new Map() };
  const verify = vi.fn(async () => true);
  const proof = { key: 'first', volume: true, requireSpeech: true, seriesSearch, verify };
  search.mockResolvedValue([release(book.title, 'first'), release('Emma', 'second')]
    .map(row => ({ ...row, downloadUrl: '/1/download' })));
  vi.mocked(PersonalProwlarr.prototype.payload).mockRestore();
  const fetchPayload = vi.fn(async (_url: URL, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return new Response('torrent');
  });
  vi.stubGlobal('fetch', fetchPayload);
  const first = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(first.signal);
  try {
    await expect(source.find(book, edition, proof)).resolves.toBeDefined();
    first.abort();
    await expect(source.find({ ...book, title: 'Emma' }, edition, { ...proof, key: 'second' })).resolves.toBeDefined();
    expect(search).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledWith('torrent', 'Collected novels', expect.any(Function), 7020);
    expect(fetchPayload).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledTimes(2);
    const adapters = vi.mocked(qb.createQBittorrentAdapter).mock.calls;
    expect(adapters[0][2].aborted).toBe(true);
    expect(adapters[1][2].aborted).toBe(false);
  } finally { source.close(); db.close(); }
});

it('keeps staged series searches separate and retries a failed search on a later volume', async () => {
  const { db, instance, search, release } = localSearch();
  const source = instance();
  const seriesSearch = { query: 'Collected novels', listings: new Map() };
  const proof = { key: 'first', volume: true, requireSpeech: true, seriesSearch, verify: async () => true };
  search.mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce([release(book.title, 'first'), release('Persuasion', 'third')])
    .mockResolvedValueOnce([release('Emma', 'second')]);
  try {
    await expect(source.find(book, edition, proof)).resolves.toBeDefined();
    await expect(source.find({ ...book, title: 'Emma' }, edition, { ...proof, key: 'second' })).resolves.toBeDefined();
    await expect(source.find({ ...book, title: 'Persuasion' }, edition, { ...proof, key: 'third' })).resolves.toBeDefined();
    expect(search).toHaveBeenCalledTimes(3);
    expect(vi.mocked(PersonalProwlarr.prototype.payload).mock.calls.map(([row]) => row.guid)).toEqual(['first', 'second', 'third']);
  } finally { source.close(); db.close(); }
});

it('requires the full volume title and skips parent collection discovery for volume requests', async () => {
  const { db, instance, search, release, add } = localSearch();
  const source = instance();
  const volume = { ...book, title: book.title + ': The Visit', series: [{ title: 'Collected novels', seq: '2' }] };
  const short = { ...edition, minutes: 50 };
  const abbreviated = release(book.title, 'abbreviated');
  expect(ebookMatch(volume, short).forSpeechCheck(abbreviated.title)).toBeDefined();
  vi.stubEnv('EBOOK_ANNA_INDEX', 'test');
  const discover = vi.spyOn(collections, 'collectionBooks').mockReturnValue([]);
  search.mockResolvedValue([abbreviated]);
  const proof = { key: 'volume', volume: true, requireSpeech: true, verify: vi.fn(async () => true),
    extractStory: vi.fn(async () => undefined), seriesSearch: { query: 'Collected novels', listings: new Map() } };
  try {
    await expect(source.find(volume, short, proof)).resolves.toBeUndefined();
    expect(search).toHaveBeenCalledTimes(2);
    expect(add).not.toHaveBeenCalled();
    expect(proof.verify).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
  } finally { source.close(); db.close(); }
});

it.each(['creator', 'publicationTitle'] as const)('requires speech confirmation if EPUB lacks %s in fine mode', async field => {
  const { db, file, instance, search, release } = localSearch();
  Object.assign(file, { publicationTitle: book.title, creator: book.authors[0], [field]: undefined });
  search.mockResolvedValueOnce([release(book.title, 'primary')]).mockResolvedValue([]);
  const proof = { key: 'reader', verify: vi.fn(async () => false) };
  try {
    await expect(instance().find(book, edition, proof)).rejects.toThrow('Ebook indexer acquisition failed');
    expect(proof.verify).toHaveBeenCalledOnce();
  } finally { db.close(); }
});

it.each([false, true])('shares three attempts across normal, staged and collection searches (empty direct search %s)', async empty => {
  const { db, instance, search, add, release, file } = localSearch();
  const story = { ...book, series: [{ title: 'Series', seq: '1' }] };
  const short = { ...edition, minutes: 40 };
  const extractStory = vi.fn(async () => empty ? file : undefined);
  vi.stubEnv('EBOOK_ANNA_INDEX', 'test');
  vi.spyOn(collections, 'collectionBooks').mockReturnValue([{ ...book, title: 'Volume A' }, { ...book, title: 'Volume B' }]);
  search.mockResolvedValueOnce(empty ? [] : [release(book.title, 'primary')])
    .mockResolvedValueOnce(empty ? [] : [release(book.title, 'secondary')])
    .mockResolvedValueOnce([]) // Author lookup.
    .mockResolvedValueOnce([release('Volume A', 'first collection')])
    .mockResolvedValueOnce([release('Volume B', 'second collection')]);
  try {
    const result = instance().find(story, short, { key: 'reader', verify: async () => false, extractStory });
    if (empty) await expect(result).resolves.toMatchObject({ file });
    else await expect(result).rejects.toThrow('Ebook indexer acquisition failed');
    expect(extractStory).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledTimes(empty ? 1 : 3);
  } finally { db.close(); }
});

it.each([true, false])('extracts only the requested story, with catalog series present %s', async hasSeries => {
  const { db, instance, search, release, file } = localSearch();
  const story = { ...book, series: hasSeries ? [{ title: 'Series', seq: '1' }] : [] };
  const excerpt = { ...file, revision: 'excerpt' };
  const extract = vi.fn(async () => excerpt);
  vi.stubEnv('EBOOK_ANNA_INDEX', 'test');
  vi.spyOn(collections, 'collectionBooks').mockReturnValue([{ ...book, title: 'Volume A' }]);
  search.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValueOnce([release('Volume A', 'collection')]);
  try {
    const result = await instance(extract).find(story, { ...edition, minutes: 40 });
    expect(result?.file).toBe(excerpt);
    expect(extract).toHaveBeenCalledWith(file, story.title);
  } finally { db.close(); }
});

it('reopens a stale completed file without searching or submitting a second release', async () => {
  const {db, instance, file, search, add} = localSearch();
  const source=instance();
  const read=vi.mocked(releases.completedEbook);
  read.mockRejectedValueOnce(Object.assign(new Error('stale'), {code:'Unknown system error -116',errno:-116}));
  read.mockRejectedValueOnce(new Error('interrupted stream', {cause:{code:'ENOTCONN'}}));
  read.mockResolvedValueOnce(file.bytes);
  try {
    const proof={key:'user',verify:vi.fn(async()=>true)};
    expect((await source.find(book,edition,proof))?.file).toEqual(file);
    expect(add).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(3);
    expect(proof.verify).toHaveBeenCalledOnce();
  } finally { source.close(); db.close(); }
});

it('tries different releases ahead of duplicate labels and identical sizes', async () => {
  const { db, instance, search, release, add } = localSearch();
  const primary = release(book.title, 'first');
  search.mockResolvedValueOnce([
    primary,
    { ...primary, guid: 'same', title: 'Pride.and.Prejudice.by.Jane.Austen.[ENG.EPUB]' },
    { ...primary, guid: 'same size', title: 'Jane Austen - Pride and Prejudice [ENG / EPUB]' },
    { ...primary, guid: 'same label', size: 4004 },
    { ...primary, guid: 'different', size: 2025, title: 'Jane Austen - Pride and Prejudice (retail) [ENG / EPUB]' },
    { ...primary, guid: 'unique', size: 4025, title: 'Pride and Prejudice by Jane Austen [ENG / EPUB MOBI]' },
  ]);
  const payloads = vi.mocked(PersonalProwlarr.prototype.payload);
  try {
    const proof = { key: 'reader', verify: async () => false };
    await expect(instance().find(book, edition, proof)).rejects.toThrow('Ebook indexer acquisition failed');
    expect(add).toHaveBeenCalledTimes(3);
    expect(payloads.mock.calls.map(([row]) => row.guid)).toEqual(['first', 'different', 'unique']);
  } finally { db.close(); }
});

it.each([true, false])('keeps the third attempt available for a verified short story collection (evidence %s)', async evidence => {
  const { db, instance, search, release, add, file } = localSearch();
  vi.stubEnv('EBOOK_ANNA_INDEX', 'test');
  const story = { ...book, series: [{ title: 'Series', seq: '1' }] };
  const extract = vi.fn(async () => file);
  vi.spyOn(collections, 'collectionBooks').mockReturnValue(evidence ? [{ ...book, title: 'Volume A' }] : []);
  search.mockResolvedValueOnce(['first', 'second', 'third'].map((id, i) => ({ ...release(book.title, id), size: 1000 + i })))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([release('Volume A', 'collection')]);
  try {
    const result = instance(extract).find(story, { ...edition, minutes: 45 }, { key: 'reader', verify: async () => false });
    if (evidence) await expect(result).resolves.toMatchObject({ file });
    else await expect(result).rejects.toThrow('Ebook indexer acquisition failed');
    expect(add).toHaveBeenCalledTimes(3);
    const payloads = vi.mocked(PersonalProwlarr.prototype.payload);
    expect(payloads.mock.calls.map(([row]) => row.guid)).toEqual(['first', 'second', evidence ? 'collection' : 'third']);
  } finally { db.close(); }
});

it('retains existing jobs first and prefers a different provider over another copy from the same one', () => {
  const choice = (tag: string, source: string, title: string) => ({ tag, row: { title, source, size: 1000 } });
  const ranked = [
    choice('new', 'first', 'Author - Title (epub)'),
    choice('active', 'first', 'Author.Title.epub'),
    choice('copy', 'first', 'Author - Title [epub]'),
    choice('other', 'second', 'Author - Title [epub]'),
  ];
  const order = [...diverseEbookChoices(ranked, new Map([['active', 'job']]))];
  expect(order.map(c => c.tag)).toEqual(['active', 'other', 'new', 'copy']);
});

it('uses an existing job first without spending the entire budget on existing copies', () => {
  const cached = ['a','b','c'].map(tag => ({ tag, row: { source: 'first', title: 'Duplicate', size: 1000 } }));
  const fresh = { tag: 'd', row: { source: 'other', title: 'Another edition', size: 1200 } };
  const previous = new Map(cached.map(c => [c.tag, c.tag]));
  const order = [...diverseEbookChoices([fresh, ...cached], previous)];
  expect(order.map(c => c.tag)).toEqual(['a','d','b','c']);
});

const english = 'When she reached the house, he said that they would go there with her before the sun came out. ';
const portuguese = 'Quando chegou à casa, ele disse que iriam até lá com ela antes de o sol nascer. ';

it.each([true, false])('requires speech to correct a conflicting publication language (confirmed %s)', async confirmed => {
  const { db, instance, file } = localSearch();
  Object.assign(file, { publicationTitle: book.title, creator: book.authors[0], language: 'pt-BR',
    chapters: [{ title: 'One', paragraphs: [english.repeat(100)] }] });
  const verify = vi.fn(async () => confirmed);
  try {
    const result = instance().find(book, edition, { key: 'reader', verify });
    if (confirmed) await expect(result).resolves.toMatchObject({ file: { language: 'en', revision: file.revision } });
    else await expect(result).rejects.toThrow('Ebook indexer acquisition failed');
    expect(verify).toHaveBeenCalledWith(file);
    expect(file.language).toBe('pt-BR');
  } finally { db.close(); }
});

it.each([
  [english.repeat(20) + portuguese.repeat(90), 'ENG', 'pt'],
  [english.repeat(15) + portuguese.repeat(30) + english.repeat(15), 'ENG', 'pt'],
  [english.repeat(100), 'FRENCH', 'en'],
  [english.repeat(2), 'ENG', 'pt'],
] as const)('rejects insufficient language evidence in case %#', async (text, language, embedded) => {
  const { db, instance, file, search, release } = localSearch();
  const primary = release(book.title, 'other');
  search.mockResolvedValue([{ ...primary, title: primary.title.replace('ENG', language) }]);
  Object.assign(file, { publicationTitle: book.title, creator: book.authors[0], language: embedded,
    chapters: [{ title: 'One', paragraphs: [text] }] });
  const verify = vi.fn(async () => true);
  try {
    await expect(instance().find(book, { ...edition, language }, { key: 'reader', verify })).rejects.toThrow();
    expect(verify).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('does not override an English listing with a conflicting EPUB language when speech is unavailable', async () => {
  const { db, instance, file } = localSearch();
  Object.assign(file, { language: 'pt', chapters: [{ title: 'One', paragraphs: [english.repeat(100)] }] });
  try {
    await expect(instance().find(book, edition)).rejects.toThrow('Ebook indexer acquisition failed');
  } finally { db.close(); }
});

it('keeps mandatory speech separate from exact metadata requests and excludes PDFs', async () => {
  const { db, instance, file, search, release } = localSearch();
  Object.assign(file, { publicationTitle: book.title, creator: book.authors[0] });
  const epub = release(book.title, 'primary');
  search.mockResolvedValue([epub, { ...epub, title: epub.title.replace('EPUB','PDF'), guid: 'pdf' }]);
  const source = instance();
  const verify = vi.fn(async () => false);
  const proof = { key: 'reader', verify };
  try {
    const exact = source.find(book, edition, proof);
    const required = source.find(book, edition, { ...proof, requireSpeech: true });
    await Promise.all([
      expect(exact).resolves.toMatchObject({ file }),
      expect(required).rejects.toThrow('Ebook indexer acquisition failed'),
    ]);
    expect(verify).toHaveBeenCalledOnce();
    expect(vi.mocked(PersonalProwlarr.prototype.payload).mock.calls.every(([row]) => row.guid === 'primary')).toBe(true);
  } finally { db.close(); }
});

it.each([true, false])('tries verified story extraction after failed direct alignment only for oversized books (%s)', async large => {
  const { db, instance, file } = localSearch();
  file.chapters = ['Introduction', book.title].map(title => ({ title, paragraphs: [english.repeat(large ? 100 : 2)] }));
  const excerpt = { ...file, revision: 'verified section', chapters: file.chapters.slice(1) };
  const verify = vi.fn(async () => false);
  const extractStory = vi.fn(async () => excerpt);
  try {
    const result = instance().find(book, { ...edition, minutes: 10 }, { key: 'reader', verify, extractStory });
    if (large) {
      await expect(result).resolves.toMatchObject({ file: excerpt, source: 'Prowlarr / qBittorrent (collection)' });
      expect(extractStory).toHaveBeenCalledWith(file, book.title);
      expect(verify.mock.invocationCallOrder[0]).toBeLessThan(extractStory.mock.invocationCallOrder[0]);
    } else {
      await expect(result).rejects.toThrow();
      expect(extractStory).not.toHaveBeenCalled();
    }
  } finally { db.close(); }
});

it('checks identical bytes once, leaving a third distinct edition available for proof', async () => {
  const { db, instance, search, release, add } = localSearch();
  search.mockResolvedValueOnce(['a','b','c','d'].map(id => release(book.title, id)));
  const read = vi.mocked(releases.completedEbook);
  for (const value of ['bad', 'same', 'same', 'good']) read.mockResolvedValueOnce(Buffer.from(value));
  const verify = vi.fn(async () => false).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  try {
    await expect(instance().find(book, edition, { key: 'reader', verify })).resolves.toMatchObject({ file: { format: 'epub' } });
    expect(add).toHaveBeenCalledTimes(4);
    expect(verify).toHaveBeenCalledTimes(3);
  } finally { db.close(); }
});

it('bounds duplicate lookups even if every mirror supplies the same file', async () => {
  const { db, instance, search, release, add } = localSearch();
  search.mockResolvedValue(Array.from({ length: 25 }, (_, i) => release(book.title, String(i))));
  vi.mocked(releases.completedEbook).mockResolvedValue(Buffer.from('mirror'));
  const verify = vi.fn(async () => false);
  try {
    await expect(instance().find(book, edition, { key: 'reader', verify })).rejects.toThrow();
    expect(add).toHaveBeenCalledTimes(6);
    expect(verify).toHaveBeenCalledOnce();
  } finally { db.close(); }
});

it('switches indexers after a broken download even within a single downloader', async () => {
  const { db, instance, search, release } = localSearch();
  search.mockResolvedValueOnce([release(book.title, 'first'), { ...release(book.title, 'same'), size: 1500 },
    { ...release(book.title, 'other'), indexerId: 2 }]);
  const payload = vi.mocked(PersonalProwlarr.prototype.payload);
  payload.mockRejectedValueOnce(new Error('Unavailable'));
  try {
    await expect(instance().find(book, edition, { key: 'reader', verify: async () => true })).resolves.toBeDefined();
    expect(payload.mock.calls.map(([row]) => row.guid)).toEqual(['first', 'other']);
  } finally { db.close(); }
});

it.each([true, false])('offers the last attempt to staged fallback after repeated failures (availability %s)', async available => {
  const { db, instance, search, release } = localSearch();
  search.mockResolvedValueOnce(['a','b','c'].map(id => release(book.title, id)))
    .mockResolvedValueOnce(available ? [{ ...release(book.title, 'fallback'), indexerId: 2 }] : []);
  const payload = vi.mocked(PersonalProwlarr.prototype.payload);
  payload.mockRejectedValueOnce(new Error('Broken')).mockRejectedValueOnce(new Error('Broken'));
  try {
    await expect(instance().find(book, edition, { key: 'reader', verify: async () => true })).resolves.toBeDefined();
    expect(payload.mock.calls.map(([row]) => row.guid)).toEqual(['a', 'b', available ? 'fallback' : 'c']);
  } finally { db.close(); }
});
