import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { openDatabase } from '../db/sqlite.js';
import { loadConfig } from '../config.js';
import { resolveMode } from './mode.js';
import { LocalMedia } from './media.js';
import { Accounts } from './accounts.js';

test('only attaches verified local cues to the matching edition, uses them for listening, and preserves fallback', async () => {
  const db = openDatabase(':memory:');
  const mediaDir = mkdtempSync(join(tmpdir(),'audiostream-alignment-'));
  const folder = join(mediaDir,'book');
  mkdirSync(folder);
  try {
    const config = { ...loadConfig(), dbPath:':memory:', mediaDir, nodeEnv:'test', mode:'standalone' as const };
    expect(resolveMode(db,config)).toBe('standalone');
    const media = new LocalMedia(mediaDir,db);
    const track = join(folder,'test.wav');
    execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=duration=1',track]);
    const recording = createHash('sha256').update(readFileSync(track)).digest('hex');
    const revision = createHash('sha256').update('ebook').digest('hex');
    const sidecar = {
      revision, audioSha256: [recording],
      cues: [{ word:1, endWord:3, start:.75, end:1 }],
    };
    const align = (data: unknown) => writeFileSync(join(folder,'alignment.json'),JSON.stringify(data));
    align(sidecar);
    const [{ id }] = await media.getLibraryItems('');
    expect(media.alignment(id,revision)).toBeUndefined();
    db.prepare("INSERT INTO ebook_assets VALUES (?, 'epub', x'01', ?)").run(revision,
      JSON.stringify([{ title:'Book', paragraphs:['one two three four'] }]));
    expect(media.alignment(id,'other')).toBeUndefined();
    expect(media.alignment(id,revision)).toMatchObject({ words:4, cues:sidecar.cues });
    align({ ...sidecar, audioSha256: ['0'.repeat(64)] });
    expect(await media.scan()).toMatchObject({items:1,errors:[expect.stringContaining('alignment')]});
    expect(media.alignment(id,revision)).toBeUndefined();
    align({ ...sidecar, cues:[...sidecar.cues, ...sidecar.cues] });
    expect(await media.scan()).toMatchObject({items:1,errors:[expect.stringContaining('alignment')]});
    expect(media.alignment(id,revision)).toBeUndefined();
    align(sidecar);
    const accounts = new Accounts(db);
    const code = accounts.invite('reader');
    const password = 'fixture-password';
    await accounts.redeem('reader',code,password);
    db.prepare(`INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,revision,attached_item_id,updated_at)
      VALUES (?,'book','{}','{}','ready',?,?,1)`).run(accounts.list()[0].id,revision,id);
    const app = await buildApp({ config, db });
    try {
      const login = await app.inject({method:'POST', url:'/api/auth/login', payload:{username:'reader', password}});
      const headers = { cookie: login.headers['set-cookie']!.toString().split(';')[0] };
      const url = '/api/ebooks/progress?id=book&revision=' + revision;
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers })).json().alignment).toMatchObject({words:4, cues:sidecar.cues});
      const move = async (offset: number, changedAt: number) => (await app.inject({
        method:'POST', url, headers, payload:{offset,total:4,changedAt},
      })).json();
      expect((await move(1,10)).audio.offset).toBe(.75);
      const play = await app.inject({method:'POST', url:'/api/player/' + id + '/play', headers});
      expect(play.json().session).toMatchObject({ currentTime:.75, fromReader:true });
      expect((await move(0,11)).audio.offset).toBe(0);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(mediaDir, { recursive:true, force:true });
  }
});
