import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const run = promisify(execFile);
const types = new Map(Object.entries({
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.webm': 'audio/webm',
  '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.epub': 'application/epub+zip', '.pdf': 'application/pdf',
}));

export function mimeType(name: string) {
  return types.get(extname(name).toLowerCase()) ?? 'application/octet-stream';
}

export function digest(key: string) {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export type MediaFile = {
  path: string;
  size: number;
  mtime: number;
  revision: string;
};

export async function inspect(root: string, relative: string): Promise<MediaFile> {
  const path = join(root, relative);
  if (await realpath(path) !== path) throw new Error('Unexpected link in media path');
  const file = await stat(path);
  if (!file.isFile() || !file.size) throw new Error('Missing or empty file');
  return {
    path, size: file.size, mtime: file.mtimeMs,
    revision: digest([file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':')),
  };
}

type Probe = {
  duration: number;
  tags: Record<string, string>;
  chapters: { start: number; end: number; title?: string }[];
  artwork?: number;
};

// Permit only the local media demuxers. In particular a mislabeled playlist
// must not cause requests to another service or open nested playlists.
const inputOptions = ['-v', 'error', '-protocol_whitelist', 'file',
  '-format_whitelist', 'mp3,mov,aac,flac,wav,ogg,matroska'];

export async function probe(db: DatabaseSync, file: MediaFile): Promise<Probe> {
  const cached = db.prepare('SELECT revision, data FROM local_audio_probes WHERE path=?').get(file.path);
  if (cached?.revision === file.revision) return JSON.parse(String(cached.data));

  const { stdout } = await run('ffprobe', [...inputOptions, '-show_format', '-show_streams',
    '-show_chapters', '-of', 'json', '-i', file.path], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const data: {
    format: { duration?: string; tags?: Record<string,string> };
    streams: { codec_type: string; index: number; disposition?: {attached_pic?: number};
      duration?: string; tags?: Record<string,string> }[];
    chapters: { start_time: string; end_time: string; tags?: { title?: string } }[];
  } = JSON.parse(stdout);
  const audio = data.streams.find(s => s.codec_type === 'audio');
  const duration = Number(audio?.duration ?? data.format.duration);
  if (!audio || !Number.isFinite(duration) || duration <= 0) throw new Error('Missing audio or duration');
  const tags = Object.fromEntries(Object.entries({ ...audio.tags, ...data.format.tags })
    .map(([key, value]) => [key.toLowerCase(), value.trim()]));
  const result = {
    duration, tags,
    artwork: data.streams.find(s => s.disposition?.attached_pic)?.index,
    chapters: data.chapters.map(c => ({
      start: Math.max(0, Number(c.start_time)), end: Math.min(duration, Number(c.end_time)),
      title: c.tags?.title,
    })).filter(c => c.end > c.start).sort((a,b) => a.start - b.start),
  };
  db.prepare('INSERT OR REPLACE INTO local_audio_probes (path, revision, data) VALUES (?, ?, ?)')
    .run(file.path, file.revision, JSON.stringify(result));
  return result;
}

export async function embeddedCover(file: MediaFile, stream: number) {
  const current = await inspect(dirname(file.path), basename(file.path));
  if (current.revision !== file.revision) throw new Error('Cover source changed');
  const { stdout } = await run('ffmpeg', [...inputOptions, '-i', file.path, '-map', '0:' + stream,
    '-frames:v', '1', '-vf', 'scale=600:-1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
  { encoding: 'buffer', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  return new Response(new Uint8Array(stdout), { headers: { 'content-type': 'image/jpeg' } });
}

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || !(match[1] || match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

// Recheck the opened file against the scanned revision before sending bytes.
// A file removed or replaced after indexing must never be served as that edition.
export async function serve(file: MediaFile, range?: string, ifRange?: string): Promise<Response> {
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    const revision = digest([actual.dev, actual.ino, actual.size, actual.mtimeMs, actual.ctimeMs].join(':'));
    if (!actual.isFile() || revision !== file.revision || await realpath(file.path) !== file.path) {
      await handle.close();
      return new Response(null, { status: 404 });
    }

    const etag = '"' + revision + '"';
    const modified = new Date(file.mtime).toUTCString();
    const headers = new Headers({
      'accept-ranges': 'bytes', 'etag': etag, 'last-modified': modified,
      'content-type': mimeType(file.path),
    });
    const partial = range && (!ifRange || ifRange === etag || ifRange === modified);
    const bounds = partial ? byteRange(range, file.size) : { start: 0, end: file.size - 1 };
    if (!bounds) {
      headers.set('content-range', 'bytes */' + file.size);
      await handle.close();
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = bounds;
    headers.set('content-length', String(end - start + 1));
    if (partial) headers.set('content-range', 'bytes ' + start + '-' + end + '/' + file.size);
    const stream = handle.createReadStream({ start, end, autoClose: true });
    // Node's default Web Stream strategy counts chunks, not bytes, which can
    // otherwise enqueue the entire recording for a slow listener.
    const body = Readable.toWeb(stream, { strategy: {
      highWaterMark: 128 * 1024, size: (chunk: Uint8Array) => chunk.byteLength,
    } });
    return new Response(body as ReadableStream, { status: partial ? 206 : 200, headers });
  } catch (error) {
    await handle.close();
    throw error;
  }
}
