import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { buildUnmatchedAbsCatalogBook } from '../services/catalog.js';
import { Accounts } from './accounts.js';
import { localLibrary, ListenerData } from './library.js';
import { LocalMedia } from './media.js';

async function fixture() {
  const mediaDir = mkdtempSync(join(tmpdir(), 'as-policy-'));
  const db = openDatabase(':memory:');
  const config = { ...loadConfig(), mediaDir, dbPath: ':memory:', nodeEnv:'test', mode:'standalone' as const };
  const media = new LocalMedia(mediaDir, db);
  const accounts = new Accounts(db);
  const data = new ListenerData(db);
  const library = localLibrary(media, accounts, data);
  const user = 'sam';
  const password = 'sample password';
  const code = accounts.invite(user);
  await accounts.redeem(user, code, password);
  const id = accounts.idFor(user);
  for (const [key, explicit] of [['adult', true], ['family', false], ['unrated', undefined]] as const) {
    const folder = join(mediaDir, key);
    mkdirSync(folder);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', join(folder, 'book.wav')]);
    writeFileSync(join(folder,'cover.jpg'),'cover');
    writeFileSync(join(folder,key+'.epub'),'book');
    if (explicit) writeFileSync(join(folder,'metadata.json'), '{"explicit":false}');
    media.bindLegacyItem(key,key,[{filename:'book.wav',ino:'track'}], { title:key,explicit });
  }
  const app = await buildApp({ db, config });
  onTestFinished(async () => { await app.close(); rmSync(mediaDir,{recursive:true,force:true}); });
  const login = await app.inject({method:'POST',url:'/api/auth/login',payload:{username:user,password}});
  const cookie = 'audiostream_session=' + login.cookies[0].value;
  const get = (url:string) => app.inject({ url, headers:{cookie} });
  return { accounts,id,library,db,app,get,cookie,token:(await accounts.login(user,password))!.token };
}

it('applies changes to the same session and hides explicit and unrated local books on all media paths', async () => {
  const {accounts,id,library,token} = await fixture();
  expect(accounts.list()[0].allowExplicit).toBe(true);
  expect((await library.getLibraryItems(token)).length).toBe(3);
  const session = await library.startPlayback(token,'adult');
  await library.updateProgress(token,'adult',{currentTime:0.1, timeListened:0.1});
  await library.createBookmark(token,'adult','test',0.2);
  accounts.setAllowExplicit(id,false);
  expect((await library.getLibraryItems(token)).map(item => item.id)).toEqual(['family']);
  expect(await library.searchLibrary(token,'adult')).toEqual([]);
  expect((await library.getMeProgress(token)).size).toBe(0);
  expect((await library.getHomeShelves(token)).continueListening).toEqual([]);
  for (const key of ['adult','unrated']) {
    expect(await library.getItem(token,key)).toBeNull();
    expect(await library.audioTimeline(token,key)).toBeNull();
    expect(await library.getItemProgress(token,key)).toBeNull();
    expect(await library.listBookmarks(token,key)).toEqual([]);
    expect((await library.fetchAudioStream(token,key,'track')).status).toBe(404);
    expect((await library.fetchCover(token,key)).status).toBe(404);
    expect(await library.fetchAttachedEbook(token,key,key)).toBeNull();
    await expect(library.startPlayback(token,key)).rejects.toThrow();
  }
  await expect(library.syncSession(token,session.sessionId,0.3,0.1,1,'adult')).rejects.toThrow();
  expect((await library.startPlayback(token,'family')).libraryItemId).toBe('family');
  accounts.setAllowExplicit(id,true);
  expect((await library.getItem(token,'adult'))?.progress?.currentTime).toBe(0.1);
  expect(await library.listBookmarks(token,'adult')).toHaveLength(1);
});

it('protects cached search, ebooks, saved books, queue and previous stream URLs after restrictions change',async () => {
  const {accounts,id,library,token,db,get,app,cookie} = await fixture();
  const book = buildUnmatchedAbsCatalogBook((await library.searchLibrary(token,'adult'))[0]);
  const headers = {cookie};
  const insert = db.prepare(`INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,revision,source,attached_item_id,updated_at)
    VALUES (?, ?, ?, ?, 'ready', 'legacy', 'Local library', ?, 1)`);
  db.exec("INSERT INTO ebook_assets VALUES('legacy','epub',X'03','[]')");
  insert.run(id,book.id,JSON.stringify(book),JSON.stringify(book.defaultEdition),'adult');
  const file = '/api/ebooks/file?id=' + encodeURIComponent(book.id);
  const search = '/api/search?q=adult';
  expect((await get(search)).json().total).toBe(1);
  expect((await get(file)).statusCode).toBe(200);
  for (const url of ['/api/saved','/api/queue']) {
    expect((await app.inject({method:'POST',url,headers,payload:{book}})).statusCode).toBe(200);
    expect((await get(url)).json().items).toHaveLength(1);
  }
  accounts.setAllowExplicit(id,false);
  for (const url of [file, file.replace('/file','/chapters'),file.replace('/file','/progress')+'&revision=legacy',
    '/api/player/stream/adult/track', '/api/player/download/adult/track','/api/player/adult/download-session',
    '/api/covers/adult','/api/items/adult','/api/items/adult/bookmarks']) {
    expect((await get(url)).statusCode,url).toBe(404);
  }
  expect((await get(search)).json().total).toBe(0);
  expect((await get('/api/search?q=family')).json().total).toBe(1);
  expect((await get('/api/player/stream/family/track')).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:'/api/player/adult/play',headers})).statusCode).toBe(404);
  for (const url of ['/api/saved','/api/queue','/api/ebooks']) {
    expect((await get(url)).json().items).toEqual([]);
  }
  const sync = await app.inject({method:'POST',url:'/api/sync',headers,payload:{}});
  expect(sync.json()).toMatchObject({queue:{items:[]},saved:[]});
  accounts.setAllowExplicit(id,true);
  expect((await get(file)).statusCode).toBe(200);
  expect((await get('/api/saved')).json().items).toHaveLength(1);
});
