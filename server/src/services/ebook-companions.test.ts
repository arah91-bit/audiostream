import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import type { CatalogBook, Edition } from '@audiostream/shared';
import { openDatabase } from '../db/sqlite.js';
import { AbsClient } from '../clients/abs.js';
import { EbookImports } from './ebook-imports.js';
import type { EbookFile } from './ebook-files.js';
import { packageStory } from './ebook-alignment.js';
import { projectPassage } from './passage-map.js';
import { refinePassage } from './passage-inference.js';
import { localCompanions, type Manifest } from './ebook-companions.js';
import { volumeId } from './ebook-parts.js';

vi.mock('./passage-inference.js', () => ({ refinePassage: vi.fn() }));
const edition = { primaryAsin: 'B001234567', asins: ['B001234567'], libraryItemId: 'recording', title: 'Set',
  narrators: [], minutes: 40, isGraphicAudio: false, isUnabridged: true, isUsaRegion: true,
  partCount: 1, coverUrl: null, releaseDate: null } as Edition;
const book = { id: 'abs::recording', title:'Box Set', authors:['A Writer'], series: [{ title:'Stories', seq:'1-2' }],
  subtitle:null, defaultEdition:edition, editions:[edition], libraryItemId:'recording', inLibrary:true,
  summary:null, coverUrl:null } as CatalogBook;
const recording = {
  id:'recording', libraryId:'books', language:'en', path:'/audio/Set', asin:null, narrators:[], trackSizes:[123456], trackPaths:['set.m4b'],
  session: { title:book.title, libraryItemId:'recording', duration:2400, sessionId:'offline', currentTime:0,
    authorName:'A Writer', narratorName:null, coverUrl:'',
    tracks:[{ino:'track',startOffset:0,duration:2400,streamUrl:'',mimeType:'audio/mp4',index:0}],
    chapters:[{id:1,title:'Book 1: Paper Boats',start:0,end:1200},{id:2,title:'Book 2: Red Ships',start:1200,end:2400}] },
} as Manifest;
const settings = { passageSyncMode:'fine', speechUrl:'http://speech.test', absLibraryId:'books' };
let db: ReturnType<typeof openDatabase>;
let imports: EbookImports;
const find = vi.fn<import('./ebook-indexers.js').EbookIndexers['find']>();
const abs = new AbsClient('http://abs.test','books');
const files = new Map<string,EbookFile>();
beforeEach(async () => {
  vi.spyOn(abs,'getAudioManifest').mockResolvedValue(recording);
  vi.spyOn(abs,'fetchAttachedEbook').mockResolvedValue(null);
  db = openDatabase(':memory:');
  imports = new EbookImports(db,abs,[], {find,close:vi.fn()},()=>settings);
  for (const title of ['Paper Boats','Red Ships']) files.set(title, (await packageStory(
    {revision:'base',language:'en'} as EbookFile, title, [('word '.repeat(2400)+title).trim()]))!);
  find.mockReset().mockImplementation(async (target, _edition, proof) => {
    expect(proof?.requireSpeech).toBe(true);
    const file = files.get(target.title)!;
    if (file && await proof?.verify(file)) return {file,source:'fixture'};
  });
  vi.mocked(refinePassage).mockImplementation(async (_abs,_token,_session,time) =>
    ({ time:time-1,word:Math.round(time*2),accuracy:'speech' }));
});
afterEach(async () => { await imports.close(); db.close(); vi.restoreAllMocks(); });

it('imports distinct EPUBs for one recording, uses absolute time and preserves private checkpoints', async () => {
  imports.start('user','listener',book,edition);
  await setImmediate();
  const items = imports.list('user','listener').sort((a,b)=>a.volume!.number-b.volume!.number);
  expect(items.map(i=>i.book.title)).toEqual(['Paper Boats','Red Ships']);
  expect(items.map(i=>i.volume?.number)).toEqual([1,2]);
  expect(items[0].volume).toMatchObject({parentId:book.id,start:0,end:1200,total:2});
  expect(items[1].volume).toMatchObject({parentId:book.id,start:1200,end:2400,total:2});
  expect(imports.chapters('user',items[1].book.id)?.[0].title).toBe('Red Ships');
  expect(imports.asset('stranger',items[1].book.id)).toBeUndefined();
  expect(imports.passagePair('user',items[1].book.id)?.itemId).toBe('recording');
  const mapped=db.prepare('SELECT anchors_json FROM passage_maps WHERE ebook_revision=?').get(items[1].asset!.revision)!;
  const points=JSON.parse(String(mapped.anchors_json));
  expect(projectPassage(points,1799,'time')).toBe(1200);
  expect(projectPassage(points,1200,'word')).toBe(1799);
  expect(projectPassage(points,300,'time')).toBeNull();
  expect(db.prepare('SELECT * FROM passage_positions').all()).toEqual([]);
  expect([...localCompanions(db,'stranger',book,'Red Ships')]).toEqual([]);
  expect([...localCompanions(db,'user',book,'Red Ships')]).toHaveLength(1);
  imports.start('user','listener',book,edition);
  await setImmediate();
  expect(find).toHaveBeenCalledTimes(2);
});

it('keeps the true ordinal and audio range if the first volume is missing', async () => {
  files.delete('Paper Boats');
  imports.start('user','listener',book,edition);
  await setImmediate();
  expect(imports.list('user','listener')).toMatchObject([{book:{title:'Red Ships'},
    volume:{number:2,total:2,start:1200,end:2400}}]);
});

it('rolls back the set if a concurrent reader import already owns a volume identity', async () => {
  db.prepare("INSERT INTO ebook_imports(user_id,book_id,book_json,edition_json,status,updated_at) VALUES(?,?,?,?,'failed',?)")
    .run('user',volumeId(book.id,2),JSON.stringify(book),JSON.stringify(edition),1);
  imports.start('user','listener',book,edition);
  await setImmediate();
  expect(imports.asset('user',book.id)).toBeUndefined();
  expect(db.prepare('SELECT * FROM passage_maps').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM ebook_volumes').all()).toEqual([]);
});

it('backfills just the missing title on a later open without replacing a checkpoint or renumbering the parent', async () => {
  const first = files.get('Paper Boats')!;
  files.delete('Paper Boats');
  imports.start('user','listener',book,edition);
  await setImmediate();
  const saved = imports.list('user','listener')[0];
  db.prepare("INSERT INTO passage_positions (user_id, book_id, ebook_revision, kind, value, changed_at) VALUES(?,?,?,'text',42,100)")
    .run('user',saved.book.id,saved.asset!.revision);
  find.mockClear();
  files.set('Paper Boats',first);
  await imports.readerChapters('user',book.id,'listener');
  expect(find).not.toHaveBeenCalled();
  db.prepare("UPDATE ebook_imports SET updated_at=1").run();
  await imports.readerChapters('user',book.id,'listener');
  await setImmediate();
  expect(find.mock.calls.map(([item])=>item.title)).toEqual(['Paper Boats']);
  const items = imports.list('user','listener');
  expect(items.find(item=>item.book.id===book.id)).toMatchObject({asset:saved.asset,volume:{number:2}});
  expect(items.find(item=>item.book.id===volumeId(book.id,1))).toMatchObject({asset:{revision:first.revision},volume:{number:1}});
  expect(db.prepare('SELECT value FROM passage_positions WHERE book_id=?').get(book.id)?.value).toBe(42);
});

it('refuses to mix new recording audio into an existing partial set', async () => {
  files.delete('Paper Boats');
  imports.start('user','listener',book,edition);
  await setImmediate();
  find.mockClear();
  vi.mocked(abs.getAudioManifest).mockResolvedValue({ ...recording, trackSizes:[654321] });
  imports.retry('user','listener',book.id);
  await setImmediate();
  expect(find).not.toHaveBeenCalled();
  expect(imports.list('user','listener')).toMatchObject([{status:'ready',volume:{number:2,total:2}}]);
});

it('rolls back instead of using an older whole-recording map for an individual volume', async () => {
  const { recordingRevision } = await import('./passage-map.js');
  db.prepare('INSERT INTO passage_maps VALUES(?,?,?,?)').run(recording.session.libraryItemId, files.get('Red Ships')!.revision,
    recordingRevision(recording.session, recording.trackSizes),
    JSON.stringify([{time:100,word:1},{time:400,word:5},{time:2100,word:100}]));
  imports.start('user','listener',book,edition);
  await setImmediate();
  expect(imports.asset('user',book.id)).toBeUndefined();
  expect(db.prepare('SELECT * FROM ebook_volumes').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM passage_maps').all()).toHaveLength(1);
});
