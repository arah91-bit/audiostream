import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, lstat, mkdtemp, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { PlaybackSession } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { SpokarrBook } from '../clients/spokarr.js';
import type { MultipartImportConfig } from '../config.js';
import { stripReleaseNoise } from './grouping.js';

type Chapter = PlaybackSession['chapters'][number];
type Manifest = Awaited<ReturnType<AbsClient['getAudioManifest']>>;

export interface MultipartSource {
  asin: string;
  requestId: string;
  itemId: string;
}

interface Publication {
  parts: MultipartSource[];
  tracks: { file: string; duration: number }[];
  chapters: Chapter[];
}

const PROVENANCE = '.audiostream-publication.json';
const AUDIO_DEMUXERS = new Map([
  ['.mp3', 'mp3'], ['.m4a', 'mov'], ['.m4b', 'mov'], ['.flac', 'flac'],
  ['.ogg', 'ogg'], ['.opus', 'ogg'], ['.aac', 'aac'], ['.wav', 'wav'],
]);
const run = promisify(execFile);

export function within(parent: string, entry: string): boolean {
  const relative = path.posix.relative(parent, entry);
  return !relative || (relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative));
}

export function matchingDuration(a: number, b: number): boolean {
  return Math.abs(a - b) <= 0.25;
}

export function orderedSource(session: PlaybackSession, minimumDuration: number): boolean {
  let offset = 0;
  let previousIndex = -1;
  const inodes = new Set<string>();
  for (const track of session.tracks) {
    if (
      !Number.isFinite(track.duration) || track.duration <= 0 ||
      !matchingDuration(track.startOffset, offset) || inodes.has(track.ino) ||
      !Number.isInteger(track.index) || track.index <= previousIndex
    ) return false;
    inodes.add(track.ino);
    previousIndex = track.index;
    offset += track.duration;
  }

  let previousEnd = 0;
  const chapterIds = new Set<number>();
  for (const chapter of session.chapters) {
    if (
      !Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) ||
      chapter.start < previousEnd - 0.1 || chapter.end <= chapter.start ||
      chapter.end > offset + 0.25 || chapterIds.has(chapter.id)
    ) return false;
    previousEnd = chapter.end;
    chapterIds.add(chapter.id);
  }

  return offset > 0 && offset >= minimumDuration && matchingDuration(session.duration, offset);
}

function matchesPublication(manifest: Manifest, directory: string, publication: Publication): boolean {
  const { session, trackPaths } = manifest;
  return orderedSource(session, 0) &&
    trackPaths.length === publication.tracks.length &&
    trackPaths.every((file, index) => file === path.posix.join(directory, publication.tracks[index].file) &&
      matchingDuration(session.tracks[index].duration, publication.tracks[index].duration)) &&
    session.chapters.length === publication.chapters.length &&
    session.chapters.every((chapter, index) => {
      const expected = publication.chapters[index];
      return chapter.title === expected.title &&
        matchingDuration(chapter.start, expected.start) && matchingDuration(chapter.end, expected.end);
    });
}

export class MultipartPublisher {
  private readonly retryAt = new Map<string, number>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private readonly closeSignal = new AbortController();

  constructor(
    private readonly abs: AbsClient,
    private readonly config: MultipartImportConfig,
    private readonly warn: (error: unknown) => void,
  ) {}

  async close() {
    this.closeSignal.abort();
    await Promise.allSettled(this.pending.values());
  }

  async reconcile(parts: MultipartSource[], books: SpokarrBook[], publish: boolean): Promise<string | null> {
    const identity = parts.map(({ asin }) => asin);
    if (
      new Set(identity).size !== parts.length ||
      new Set(parts.map((part) => part.itemId)).size !== parts.length ||
      new Set(parts.map((part) => part.requestId)).size !== parts.length
    ) {
      return null;
    }
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const existing = this.pending.get(key);
    if (existing) return publish ? existing : null;
    if (!publish) return this.findPublished(key, parts).catch(() => null);

    if ((this.retryAt.get(key) ?? 0) > Date.now() || this.closeSignal.signal.aborted) return null;
    const operation = this.reconcilePublication(key, parts, books).then((itemId) => {
      if (itemId) this.retryAt.delete(key);
      return itemId;
    }).catch((error: unknown) => {
      if (!this.closeSignal.signal.aborted) this.warn(error);
      return null;
    }).finally(() => {
      this.pending.delete(key);
    });
    this.retryAt.set(key, Date.now() + 5_000);
    this.pending.set(key, operation);
    return operation;
  }

  private async readPublication(key: string, parts: MultipartSource[]): Promise<Publication | null> {
    const directory = path.join(this.config.targetDirectory, `audiostream-${key}`);
    const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return null;
    if (!entry.isDirectory()) throw new Error('Multipart publication path is occupied.');
    const publication = JSON.parse(await readFile(path.join(directory, PROVENANCE), 'utf8')) as Publication;
    if (JSON.stringify(publication.parts) !== JSON.stringify(parts)) {
      throw new Error('Multipart publication does not match its exact part requests.');
    }
    return publication;
  }

  private async findPublished(key: string, parts: MultipartSource[]): Promise<string | null> {
    const publication = await this.readPublication(key, parts);
    if (!publication) return null;
    const { absToken, absTargetDirectory, targetLibraryId } = this.config;
    const directory = path.posix.join(absTargetDirectory, `audiostream-${key}`);
    const signal = AbortSignal.any([this.closeSignal.signal, AbortSignal.timeout(15_000)]);
    const items = await this.abs.getLibraryItems(absToken, 500, signal);
    const item = items.find((candidate) => candidate.path === directory);
    if (!item) return null;
    const manifest = await this.abs.getAudioManifest(absToken, item.id, signal);
    return manifest.id === item.id && manifest.libraryId === targetLibraryId && manifest.path === directory &&
      matchesPublication(manifest, directory, publication) ? item.id : null;
  }

  private async reconcilePublication(key: string, parts: MultipartSource[], books: SpokarrBook[]) {
    const existing = await this.findPublished(key, parts);
    if (existing) return existing;
    if (!await this.readPublication(key, parts)) await this.publish(key, parts, books);
    await this.abs.triggerScan(this.config.absToken, AbortSignal.any([this.closeSignal.signal, AbortSignal.timeout(15_000)]));
    return this.findPublished(key, parts);
  }

  private async publish(key: string, parts: MultipartSource[], books: SpokarrBook[]): Promise<void> {
    const { stagingDirectory, targetDirectory, stagingLibraryId, targetLibraryId, absTargetDirectory, absToken } = this.config;
    const signal = this.closeSignal.signal;
    const [stageRoot, targetRoot] = await Promise.all([realpath(stagingDirectory), realpath(targetDirectory)]);
    if (within(targetRoot, stageRoot) || within(stageRoot, targetRoot)) {
      throw new Error('Multipart working and target directories must be separate.');
    }
    const [stageStat, targetStat] = await Promise.all([stat(stageRoot), stat(targetRoot)]);
    if (stageStat.dev !== targetStat.dev) throw new Error('Multipart directories must share a filesystem.');

    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const [stageLibrary, targetLibrary] = await Promise.all([
      this.abs.getLibrary(absToken, stagingLibraryId, lookupSignal),
      this.abs.getLibrary(absToken, targetLibraryId, lookupSignal),
    ]);
    const roots = (library: typeof stageLibrary) => library.folders
      .map((folder) => path.posix.normalize(folder.path ?? folder.fullPath ?? ''))
      .filter((folder) => path.posix.isAbsolute(folder));
    const stagingRoots = roots(stageLibrary);
    const targetRoots = roots(targetLibrary);
    if (
      stageLibrary.id !== stagingLibraryId || targetLibrary.id !== targetLibraryId ||
      stageLibrary.id === targetLibrary.id || stageLibrary.mediaType !== 'book' || targetLibrary.mediaType !== 'book' ||
      !targetRoots.includes(path.posix.resolve(absTargetDirectory)) || !stagingRoots.length ||
      stagingRoots.some((stage) => targetRoots.some((target) => within(stage, target) || within(target, stage)))
    ) throw new Error('Audiobookshelf multipart staging and publication need separate library folders.');

    const sources = await Promise.all(parts.map(async (part, index) => {
      const manifest = await this.abs.getAudioManifest(absToken, part.itemId, lookupSignal);
      if (
        manifest.id !== part.itemId || manifest.libraryId !== stagingLibraryId ||
        !manifest.path || !stagingRoots.some((root) => within(root, manifest.path!)) ||
        manifest.trackPaths.some((file) => !file || !within(manifest.path!, file)) ||
        !orderedSource(manifest.session, Math.max(0, (books[index].minutes ?? 0) - 1) * 60)
      ) throw new Error(`Audiobookshelf has no verified staged manifest for Part ${index + 1}.`);
      return manifest;
    }));

    const draft = await mkdtemp(path.join(stageRoot, 'audiostream-'));
    const publication: Publication = { parts, tracks: [], chapters: [] };
    let offset = 0;
    const primary = books[0];
    const title = stripReleaseNoise(primary.title);
    try {
      for (const [partIndex, source] of sources.entries()) {
        const { session, trackPaths } = source;
        for (const [trackIndex, track] of session.tracks.entries()) {
          signal.throwIfAborted();
          const extension = path.posix.extname(trackPaths[trackIndex] ?? '').toLowerCase();
          const demuxer = AUDIO_DEMUXERS.get(extension);
          if (!demuxer) throw new Error('Unsupported multipart audio file format.');
          const number = publication.tracks.length + 1;
          const file = `${String(number).padStart(6, '0')}${extension}`;
          const input = path.join(draft, 'source');
          const transferSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]);
          const response = await this.abs.fetchAudioStream(
            absToken, parts[partIndex].itemId, track.ino, undefined, undefined, transferSignal,
          );
          if (response.status !== 200 || !response.body) {
            await response.body?.cancel();
            throw new Error(`Audiobookshelf staged file transfer failed (${response.status}).`);
          }
          await pipeline(Readable.fromWeb(response.body as ReadableStream), createWriteStream(input, { flags: 'wx' }), { signal: transferSignal });
          const output = path.join(draft, file);
          await run('ffmpeg', [
            '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', demuxer, '-i', input,
            '-map', '0:a:0', '-c', 'copy', '-map_chapters', '-1', '-map_metadata', '-1',
            '-metadata', `track=${number}`, '-metadata', 'disc=1', output,
          ], { signal });
          await unlink(input);
          const { stdout } = await run('ffprobe', [
            '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', output,
          ], { signal });
          if (!matchingDuration(Number(stdout.trim()), track.duration)) {
            throw new Error('Staged audio duration does not match the source manifest.');
          }
          publication.tracks.push({ file, duration: track.duration });
        }
        const chapters = session.chapters.length ? session.chapters : [{
          title: `Part ${partIndex + 1}`, start: 0, end: session.duration,
        }];
        for (const chapter of chapters) {
          publication.chapters.push({
            id: publication.chapters.length,
            title: chapter.title,
            start: offset + chapter.start,
            end: offset + chapter.end,
          });
        }
        offset += session.duration;
      }

      await writeFile(path.join(draft, 'metadata.json'), JSON.stringify({
        title,
        authors: primary.authors ?? [],
        narrators: primary.narrators ?? [],
        series: primary.series?.map(({ title, seq }) => seq ? `${title} #${seq}` : title) ?? [],
        publisher: primary.publisher,
        description: primary.summary,
        genres: primary.genres,
        language: primary.language,
        asin: primary.asin,
        chapters: publication.chapters,
      }));
      await writeFile(path.join(draft, PROVENANCE), JSON.stringify(publication));
      await chmod(draft, 0o755);
      signal.throwIfAborted();
      try {
        await run('mv', [
          '--no-copy', '--no-clobber', '--no-target-directory', '--', draft,
          path.join(targetRoot, `audiostream-${key}`),
        ], { signal });
      } catch (error) {
        // Another AudioStream process may have won the atomic rename.
        if (!await this.readPublication(key, parts)) throw error;
      }
      if (!await this.readPublication(key, parts)) throw new Error('Multipart publication was not moved.');
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
  }
}
