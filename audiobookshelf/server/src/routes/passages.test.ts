import cookie from '@fastify/cookie';
import fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PassagePosition } from '@audiostream/shared';
import { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/sqlite.js';
import { sealSession, SESSION_COOKIE_NAME } from '../lib/cookie.js';
import { EbookImports } from '../services/ebook-imports.js';
import { refinePassage } from '../services/passage-inference.js';
import { recordingRevision } from '../services/passage-map.js';
import { makePlaybackProgressReconciler, type ReconcilePlaybackProgress } from '../services/playback-progress.js';
import { registerPassageRoutes } from './passages.js';

vi.mock('../services/passage-inference.js', () => ({ refinePassage: vi.fn() }));
const config = { sessionSecret: 'fixture-secret', nodeEnv: 'test' } as AppConfig;
const listener = sealSession({ absToken: 'listener-token', user: { id: 'reader', username: 'reader', type: 'user' } },
  config.sessionSecret);
const headers = { cookie: SESSION_COOKIE_NAME + '=' + listener };
const pair = { id: 'book', revision: 'edition' };
const manifest = {
  session: { libraryItemId: 'audio', duration: 1000, tracks: [], chapters: [] }, trackSizes: [],
} as unknown as Awaited<ReturnType<AbsClient['getAudioManifest']>>;
const points = [
  { time: 100, word: 1200, segment: 1 }, { time: 200, word: 1400, segment: 1 }, { time: 300, word: 1600, segment: 1 },
  { time: 400, word: 200, segment: 2 }, { time: 500, word: 400, segment: 2 }, { time: 600, word: 600, segment: 2 },
];
const refine = vi.mocked(refinePassage);
const reconcile = vi.fn<ReconcilePlaybackProgress>();
const progress = vi.fn<AbsClient['getItemProgress']>();
let app: FastifyInstance;
let abs: AbsClient;
let db: ReturnType<typeof openDatabase>;
let mode: 'fine' | 'coarse';
const stored = () => db.prepare('SELECT kind, value, changed_at FROM passage_positions').get();

function volume(start = 80, end = 650) {
  db.exec(`INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,updated_at)
    VALUES ('reader','book','{}','{}','ready',1)`);
  db.prepare("INSERT INTO ebook_volumes VALUES ('reader','book','parent',2,3,?,?)").run(start, end);
}

async function post(action: string, payload: Record<string, unknown>) {
  const response = await app.inject({ method: 'POST', url: '/api/passages/' + action, headers, payload: { ...pair, ...payload } });
  expect(response.statusCode).toBe(200);
  return response.json();
}
const resolve = (target: 'text' | 'audio', position?: PassagePosition) => post('resolve', { target, position });

beforeEach(async () => {
  app = fastify();
  await app.register(cookie);
  db = openDatabase(':memory:');
  db.prepare("INSERT INTO passage_maps VALUES ('audio', 'edition', ?, ?)").run(
    recordingRevision(manifest.session, []), JSON.stringify(points));
  abs = new AbsClient('http://abs.test', 'books');
  abs.getAudioManifest = vi.fn().mockResolvedValue(manifest);
  abs.getItemProgress = progress.mockReset().mockResolvedValue(null);
  abs.updateProgress = vi.fn();
  const ebooks = new EbookImports(db, abs, []);
  vi.spyOn(ebooks, 'passagePair').mockReturnValue({ itemId: 'audio', revision: pair.revision });
  vi.spyOn(ebooks, 'chapters').mockReturnValue([{ title: 'Book', paragraphs: ['word '.repeat(2000)] }]);
  refine.mockReset().mockResolvedValue(null);
  reconcile.mockReset().mockResolvedValue({ applied: false, position: {
    libraryItemId: 'audio', currentTime: 0, duration: 1000, progress: 0, isFinished: false, lastUpdate: 0,
  }, changedAt: 0 });
  mode = 'fine';
  registerPassageRoutes(app, db, abs, config, ebooks, () => ({ passageSyncMode: mode, speechUrl: 'http://speech.test' }), reconcile);
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.restoreAllMocks();
});

it('projects reordered ranges in either direction and mirrors the corrected absolute time', async () => {
  refine.mockResolvedValueOnce({ accuracy: 'speech', time: 199, word: 1393 });
  expect(await resolve('text', { kind: 'audio', value: 200, changedAt: 100 })).toMatchObject({
    accuracy: 'speech', time: 200, word: 1395,
  });
  refine.mockResolvedValueOnce({ accuracy: 'speech', time: 499, word: 408 });
  expect(await resolve('audio', { kind: 'text', value: 400, changedAt: 200 })).toMatchObject({
    accuracy: 'speech', time: 495, word: 400,
  });
  expect(reconcile).toHaveBeenCalledWith(expect.anything(), 'audio', 200, { currentTime: 495 }, expect.any(Function), expect.any(Function));
});

it('does not let a different spoken range override a good index projection', async () => {
  refine.mockResolvedValueOnce({ accuracy: 'speech', time: 199, word: 400 });
  expect(await resolve('text', { kind: 'audio', value: 200, changedAt: 100 })).toMatchObject({
    accuracy: 'index', time: 200, word: 1400,
  });
});

it('leaves existing progress alone on either side of a gap including newer upstream playback', async () => {
  await post('checkpoint', { position: { kind: 'text', value: 400, changedAt: 100 } });
  await post('checkpoint', { position: { kind: 'audio', value: 350, changedAt: 150 } });
  expect(stored()).toEqual({ kind:'text', value:400, changed_at:100 });
  expect(await resolve('audio', { kind: 'text', value: 800, changedAt: 200 })).toMatchObject({ time: null, word: 800 });
  expect(await resolve('text', { kind: 'audio', value: 350, changedAt: 300 })).toMatchObject({ word: 400, time: null });
  progress.mockResolvedValueOnce({ libraryItemId: 'audio', currentTime: 700, duration: 1000,
    progress: .7, isFinished: false, lastUpdate: 400 });
  expect(await resolve('text')).toMatchObject({ word: 400, time: null, position: { kind: 'text', changedAt: 100 } });
  expect(stored()).toEqual({ kind: 'text', value: 400, changed_at: 100 });
  expect(reconcile).not.toHaveBeenCalled();
  expect(refine).not.toHaveBeenCalled();
});

it('stores an intentional text checkpoint locally but mirrors only covered passages', async () => {
  await post('checkpoint', { mirror: true, position: { kind: 'text', value: 800, changedAt: 100 } });
  expect(stored()).toEqual({ kind: 'text', value: 800, changed_at: 100 });
  expect(reconcile).not.toHaveBeenCalled();
  await post('checkpoint', { mirror: true, position: { kind: 'text', value: 1200, changedAt: 200 } });
  expect(reconcile).toHaveBeenCalledWith(expect.anything(), 'audio', 200, { currentTime: 100 }, expect.any(Function), expect.any(Function));
});

it('does not mirror a text position that lost a timestamp tie', async () => {
  const position = { kind: 'text', value: 800, changedAt: 100 };
  await post('checkpoint', { position });
  const response = await post('checkpoint', { mirror: true, position: { ...position, value: 400 } });
  expect(response.position).toEqual(position);
  expect(reconcile).not.toHaveBeenCalled();
});

it('rechecks text after waiting for the audio position, before sending a mirror', async () => {
  const newer = { kind: 'text', value: 800, changedAt: 200 };
  reconcile.mockImplementationOnce(makePlaybackProgressReconciler(abs, db));
  progress.mockImplementationOnce(async () => {
    await post('checkpoint', { position: newer });
    return null;
  });
  const response = await post('checkpoint', {
    position: { kind: 'text', value: 400, changedAt: 100 }, mirror: true,
  });
  expect(response.position).toEqual(newer);
  expect(abs.updateProgress).not.toHaveBeenCalled();
  expect(response.retryMirror).toBeUndefined();
  expect(db.prepare('SELECT * FROM pending_playback_changes').all()).toEqual([]);
});

it('cancels a stale mirror when newer reading activity moves into an unspoken section', async () => {
  refine.mockImplementationOnce(async () => {
    await post('checkpoint', { position: { kind: 'text', value: 900, changedAt: 200 } });
    return { accuracy: 'speech', time: 499, word: 408 };
  });
  expect(await resolve('audio', { kind: 'text', value: 400, changedAt: 100 })).toMatchObject({ time: null, word: 900 });
  expect(reconcile).not.toHaveBeenCalled();
});

it.each([true, false])('starts only at the first verified anchor without creating progress (volume %s)', async multi => {
  if (multi) volume();
  mode = 'coarse';
  expect(await resolve('audio')).toEqual({ position: null, word: 1200, time: 100, accuracy: 'index' });
  expect(stored()).toBeUndefined();
  expect(reconcile).not.toHaveBeenCalled();
  expect(refine).not.toHaveBeenCalled();
});

it.each([
  ['untagged', JSON.stringify(points.slice(0, 3).map(({ word, time }) => ({ word, time })))],
  ['unparseable', '{broken'],
  ['not an array', '{}'],
  ['empty', '[]'],
  ['bad point', JSON.stringify([...points, null])],
  ['unconfirmed final segment', JSON.stringify(points.slice(0, 5))],
  ['missing segment tag', JSON.stringify([...points, { time: 610, word: 620 }])],
  ['ambiguous segment', JSON.stringify(points.map(p => p.segment === 2 ? { ...p, word: p.word + 1000 } : p))],
  ['invalid segment number', JSON.stringify(points.map(p => ({ ...p, segment: 0 })))],
  ['before volume', JSON.stringify([{ ...points[0], time: 70 }, ...points.slice(1)])],
  ['past volume', JSON.stringify([...points.slice(0, -1), { ...points[5], time: 700 }])],
  ['past ebook', JSON.stringify([{ ...points[0], word: 2200 }, ...points.slice(1)])],
])('blocks %s volume maps even before first playback, retaining local text', async (_name, json) => {
  volume();
  db.prepare('UPDATE passage_maps SET anchors_json=?').run(json);
  expect(await resolve('audio')).toMatchObject({ position: null, time: null });
  expect(await resolve('audio', { kind: 'audio', value: 200, changedAt: 100 })).toMatchObject({ time: null });
  expect(stored()).toBeUndefined();
  const position = { kind: 'text', value: 1400, changedAt: 200 };
  await post('checkpoint', { position, mirror: true });
  expect(await resolve('audio')).toMatchObject({ time: null, word: 1400, position });
  expect(await resolve('text')).toMatchObject({ time: null, word: 1400, position });
  expect(reconcile).not.toHaveBeenCalled();
  expect(refine).not.toHaveBeenCalled();
});

it.each(['missing', 'replaced', 'shortened'])('does not start a volume with a %s recording map', async scenario => {
  volume(80, scenario === 'shortened' ? 1500 : 650);
  if (scenario === 'missing') db.exec('DELETE FROM passage_maps');
  if (scenario === 'replaced') db.exec("UPDATE passage_maps SET audio_revision='old'");
  expect(await resolve('audio')).toMatchObject({ position: null, time: null });
  expect(await resolve('audio', { kind: 'text', value: 1400, changedAt: 100 })).toMatchObject({ word: 1400, time: null });
  expect(stored()).toBeUndefined();
  expect(reconcile).not.toHaveBeenCalled();
});

it('does not mirror or launch playback at the next volume boundary', async () => {
  volume(80, 600);
  await post('checkpoint', { mirror: true, position: { kind: 'text', value: 600, changedAt: 100 } });
  expect(await resolve('audio')).toMatchObject({ word: 600, time: null });
  expect(await resolve('audio', { kind: 'audio', value: 600, changedAt: 200 })).toMatchObject({ time: null });
  expect(reconcile).not.toHaveBeenCalled();
  expect(stored()).toEqual({ kind: 'text', value: 600, changed_at: 100 });
});

it('rejects first playback of a stale standalone excerpt while keeping the reader usable', async () => {
  db.exec("UPDATE passage_maps SET audio_revision='old'");
  const response = await app.inject({ method: 'POST', url: '/api/passages/resolve', headers, payload: { ...pair, target: 'audio' } });
  expect(response.statusCode).toBe(409);
  expect(await resolve('text')).toMatchObject({ position: null, word: null, time: null });
  await post('checkpoint', { mirror: true, position: { kind: 'text', value: 400, changedAt: 100 } });
  expect(await resolve('audio')).toMatchObject({ time: null, word: 400 });
  expect(reconcile).not.toHaveBeenCalled();
});

it('never reuses a stored, supplied or upstream audio time inside a gap', async () => {
  await post('checkpoint', { position: { kind: 'audio', value: 350, changedAt: 100 } });
  expect(await resolve('audio')).toMatchObject({ time: null });
  expect(await resolve('audio', { kind: 'audio', value: 900, changedAt: 200 })).toMatchObject({ time: null });
  progress.mockResolvedValueOnce({ libraryItemId: 'audio', currentTime: 700, duration: 1000,
    progress: .7, isFinished: false, lastUpdate: 300 });
  expect(await resolve('audio')).toMatchObject({ time: null });
  expect(stored()).toEqual({ kind: 'audio', value: 350, changed_at: 100 });
  expect(reconcile).not.toHaveBeenCalled();
  expect(refine).not.toHaveBeenCalled();
});

it('keeps ordinary whole-book playback available without a map', async () => {
  db.exec('DELETE FROM passage_maps');
  expect(await resolve('audio')).toMatchObject({ position: null, time: null });
  expect(await resolve('audio', { kind: 'text', value: 199.9, changedAt: 100 })).toMatchObject({
    accuracy: 'coarse', time: 100,
  });
});

it('returns the recording-specific offline map without creating a listening event', async () => {
  volume();
  const result = await post('resolve', { target: 'text', offline: true });
  expect(result).toMatchObject({ itemId: 'audio', duration: 1000, anchors: points, tracks: [] });
  expect(stored()).toBeUndefined();
  expect(reconcile).not.toHaveBeenCalled();
});

it('keeps text durable and requests another mirror when the audio service fails', async () => {
  reconcile.mockRejectedValueOnce(new Error('offline'));
  const position = { kind: 'text', value: 400, changedAt: 200 };
  expect(await post('checkpoint', { position, mirror: true })).toMatchObject({ position, retryMirror: true });
  expect(stored()).toEqual({ kind: 'text', value: 400, changed_at: 200 });
  await post('checkpoint', { position, mirror: true });
  expect(reconcile).toHaveBeenLastCalledWith(expect.anything(), 'audio', 200, { currentTime: 500 }, expect.any(Function), expect.any(Function));
});

it('projects PDF page progress proportionally and preserves the original time', async () => {
  db.exec(`INSERT INTO ebook_assets (revision, format, bytes, chapters_json) VALUES ('edition','pdf',x'01','[]');
    INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,updated_at,revision,attached_item_id)
    VALUES ('reader','book','{}','{}','ready',1,'edition','audio')`);
  const position = { kind: 'text' as const, value: 25_000_000, changedAt: 120 };
  expect(await resolve('audio', position)).toMatchObject({ position, time: 250 });
  expect(refine).not.toHaveBeenCalled();
});
