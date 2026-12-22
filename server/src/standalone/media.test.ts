import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { LocalMedia } from './media.js';

let db: DatabaseSync;
let root: string;
let media: LocalMedia;
const folder = (name: string) => mkdirSync(join(root, name), { recursive: true });
const file = (name: string, body: string) => writeFileSync(join(root, name), body);
const audio = (name: string, title = 'A track') =>
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1',
    '-metadata', 'title=' + title, '-metadata', 'artist=Test Author', join(root, name)]);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'audiostream-media-'));
  db = new DatabaseSync(':memory:');
  media = new LocalMedia(root, db);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('standalone audiobook library', () => {
  test('indexes a folder as a continuous timeline, naturally sorting tracks and discs', async () => {
    folder('Author/First/CD1');
    folder('Author/First/CD2');
    audio('Author/First/CD2/01.wav', 'Last');
    audio('Author/First/CD1/10.wav', 'Middle');
    audio('Author/First/CD1/2.wav', 'First');
    file('Author/First/metadata.json', JSON.stringify({
      title: 'My Book', authors: ['H. Author'], series: ['My Series #2'], asin: 'B123',
    }));
    file('Author/First/Cover.jpg', 'cover image');
    file('Author/First/My Book.epub', 'EPUB bytes');
    file('Author/First/Worksheet.pdf', 'unrelated');
    expect(await media.scan()).toEqual({items: 1, errors: []});
    const [{ id }] = await media.searchLibrary('', 'My Series', { include: 'series' });
    expect(await media.getItem('', id)).toMatchObject({
      title: 'My Book', authorName: 'H. Author', duration: 3, seriesName: 'My Series #2',
    });
    expect(await media.findItemByAsinOrTitle('', 'b123', '')).toBe(id);
    expect(await media.findItemByAsinOrTitle('', '', 'My Book', ['H. Author'])).toBe(id);
    const session = await media.startPlayback('', id);
    expect(session.chapters.map(c => [c.title, c.start, c.end])).toEqual([
      ['First',0,1], ['Middle',1,2], ['Last',2,3],
    ]);
    expect(session.tracks.map(t => t.startOffset)).toEqual([0,1,2]);
    expect(await (await media.fetchCover('', id)).text()).toBe('cover image');
    expect(await (await media.fetchAttachedEbook('', id, 'My Book'))?.text()).toBe('EPUB bytes');
    expect((await new LocalMedia(root,db).startPlayback('', id)).tracks).toEqual(session.tracks);
  });

  test('preserves embedded chapter names and offsets within a single M4B', async () => {
    file('chapter.txt', ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=400\ntitle=Prelude\n' +
      '[CHAPTER]\nTIMEBASE=1/1000\nSTART=400\nEND=1000\ntitle=Chapter 1\n');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1',
      '-i', join(root, 'chapter.txt'), '-map_chapters', '1', join(root, 'A book.m4b')]);
    const [{id}] = await media.getLibraryItems('');
    expect((await media.audioTimeline('', id))?.chapters).toEqual([
      {id:0, start:0, end:0.4, title:'Prelude'}, {id:1, start:0.4, end:1, title:'Chapter 1'},
    ]);
  });

  test('uses legacy chapters and track IDs across arbitrary subfolders', async () => {
    folder('Book/Bonus');
    audio('Book/Bonus/trailer.wav');
    audio('Book/content.wav');
    const size = readFileSync(join(root, 'Book/content.wav')).byteLength;
    const chapters = [
      {id: 2, title: 'Prologue', start: 0, end: 0.3},
      {id: 3, title: 'Main story', start: 0.3, end: 2},
    ];
    media.bindLegacyItem('Book', 'legacy', [
      {filename: 'content.wav', ino: 'old_0', size},
      {filename: 'Bonus/trailer.wav', ino: 'old_1'},
    ], undefined, chapters);
    expect(await media.scan()).toEqual({items: 1, errors: []});
    const session = await media.startPlayback('', 'legacy');
    expect(session.chapters).toEqual(chapters);
    expect(session.tracks[0]).toMatchObject({ino:'old_0', sizeBytes:size});
    file('Book/content.wav', 'wrong size');
    expect(await media.scan()).toMatchObject({items: 0, errors: [expect.stringContaining('size mismatch')]});
  });

  test('accepts only exact legacy identities and preserves playback ordering through a restart', async () => {
    folder('Title');
    audio('Title/01.wav', 'Coda');
    audio('Title/02.wav', 'Intro');
    const tracks = [{filename:'02.wav', ino:'100'}, {filename:'01.wav', ino:'111'}];
    media.bindLegacyItem('Title', 'previous-id', tracks, { title: 'Preserved title' });
    media.bindLegacyItem('Title', 'previous-id', tracks, { title: 'Preserved title' });
    expect(() => media.bindLegacyItem('Title','different-id',tracks)).toThrow();
    expect(() => media.bindLegacyItem('Another','previous-id',tracks)).toThrow();
    expect(() => media.bindLegacyItem('../parent','danger',tracks)).toThrow();
    const session = await new LocalMedia(root,db).startPlayback('', 'previous-id');
    expect(session.title).toBe('Preserved title');
    expect(session.chapters.map(c => c.title)).toEqual(['Intro','Coda']);
    expect(session.tracks.map(t => t.streamUrl)).toEqual([
      '/api/player/stream/previous-id/100', '/api/player/stream/previous-id/111',
    ]);
    renameSync(join(root,'Title/01.wav'), join(root,'Title/03.wav'));
    expect(await media.scan()).toMatchObject({items: 0, errors:[expect.stringContaining('Track inventory')]});
    expect(await media.getItem('', 'previous-id')).toBeNull();
  });

  test('loose files get distinct identities even with the same tags and title', async () => {
    audio('one.mp3');
    audio('two.mp3');
    media.bindLegacyItem('one.mp3','old',[{filename:'one.mp3',ino:'123'}]);
    const items = await media.getLibraryItems('',0);
    expect(items).toHaveLength(2);
    expect(new Set(items.map(i => i.id)).size).toBe(2);
    expect((await media.startPlayback('', 'old')).authorName).toBe('Test Author');
    expect(await media.findItemByAsinOrTitle('', '', 'A track', ['Test Author'])).toBeNull();
    expect(await media.fetchAttachedEbook('', 'old', 'A track')).toBeNull();
    expect((await media.fetchCover('', 'old')).status).toBe(404);
  });

  test('streams seek and download requests, rejects invalid ranges and falls back on stale If-Range', async () => {
    audio('test.wav');
    const bytes = readFileSync(join(root,'test.wav'));
    const [{ id }] = await media.getLibraryItems('');
    const { tracks: [{ ino }] } = await media.startPlayback('',id);
    const stream = (range?:string, ifRange?:string) => media.fetchAudioStream('',id,ino,range,ifRange);
    const first = await stream('bytes=0-3');
    expect(first.status).toBe(206);
    expect(first.headers.get('content-range')).toBe('bytes 0-3/' + bytes.length);
    expect(first.headers.get('content-length')).toBe('4');
    expect(first.headers.get('content-type')).toBe('audio/wav');
    expect(await first.text()).toBe('RIFF');
    const tail = await stream('bytes=-8',first.headers.get('etag')!);
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(bytes.subarray(-8));
    const end = await stream('bytes=44-');
    expect(Buffer.from(await end.arrayBuffer()).equals(bytes.subarray(44))).toBe(true);
    const full = await stream('bytes=1-2', '"stale"');
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);
    for (const bad of ['bytes=-0', 'bytes=9999999-','bytes=6-1','bytes=1-2,4-8','bytes=-']) {
      const rejected = await stream(bad);
      expect(rejected.status).toBe(416);
      expect(rejected.headers.get('content-range')).toBe('bytes */' + bytes.length);
    }
  });

  test('isolates broken books and never streams symlinks or an unindexed revision', async () => {
    audio('book.wav');
    file('corrupt.m4b', 'no audio');
    symlinkSync(join(root,'book.wav'), join(root,'alias.wav'));
    expect(await media.scan()).toMatchObject({items:1,errors:[expect.stringContaining('corrupt.m4b')]});
    const [{id}] = await media.getLibraryItems('');
    const { tracks: [{ino}] } = await media.startPlayback('', id);
    expect((await media.fetchAudioStream('',id,'../book.wav')).status).toBe(404);
    file('book.wav', 'unexpected replacement');
    expect((await media.fetchAudioStream('',id,ino)).status).toBe(404);
    renameSync(join(root,'book.wav'),join(root,'other.wav'));
    symlinkSync(join(root,'other.wav'),join(root,'book.wav'));
    expect((await media.fetchAudioStream('',id,ino)).status).toBe(404);
  });
});
