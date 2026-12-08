import { withLibraryStorage } from './library-storage.js';
import { matchesThroughFinalChapter } from '../clients/audnexus.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import { normalizeKey } from './grouping.js';
import { languageCode } from './narration-language.js';
import { editionCover } from '../clients/edition-cover.js';
import { AcquisitionError, RecordingMismatch } from '../lib/acquisition-error.js';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { lstat, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { GrabJob, PlaybackSession } from '@audiostream/shared';
import { AbsClient } from '../clients/abs.js';
import type { AudioImportConfig } from '../config.js';
import { matchingDuration, orderedSource, within } from './multipart-publisher.js';
import { movePublication, withPublicationDraft } from './publication-directory.js';

const run = promisify(execFile);
const provenance = '.audiostream-publication.json';
const demuxers = {
  '.mp3': 'mp3', '.m4b': 'mov', '.m4a': 'mov', '.flac': 'flac',
  '.ogg': 'ogg', '.opus': 'ogg', '.aac': 'aac', '.wav': 'wav',
} as const;
export type AudioExtension = keyof typeof demuxers;
type Chapter = PlaybackSession['chapters'][number];
type Update = (patch: Partial<GrabJob>) => void;

export interface StagedAudioFile {
  workTitle?: string;
  extension: AudioExtension;
  bytes: number;
  open(signal: AbortSignal): Promise<Response>;
}

export interface StagedRecording {
  verifyNarrators?: boolean;
  graphicAudio?: boolean;
  abridged?: boolean | null;
  files: StagedAudioFile[];
  minutes: number | null;
  metadata: {
    title: string;
    authors: string[];
    narrators: string[];
    publisher?: string | null;
    language?: string | null;
    asin?: string;
  };
}

interface Publication {
  tracks: { file: string; duration: number }[];
  chapters: Chapter[];
}

export function audioExtension(filename: string): AudioExtension | null {
  const extension = path.posix.extname(filename).toLowerCase();
  return Object.hasOwn(demuxers, extension) ? extension as AudioExtension : null;
}

function absent(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null;
  throw error;
}

export function matchesCatalogRuntime(seconds: number, minutes: number): boolean {
  const expected = minutes * 60;
  const tolerance = Math.min(180, Math.max(60, expected * 0.01));
  return Number.isFinite(seconds) && seconds > 0 && Number.isFinite(expected) && expected > 0 &&
    Math.abs(seconds - expected) <= tolerance;
}

export class StagedAudioPublisher {
  private readonly stop = new AbortController();
  private readonly pending = new Map<string, Promise<string>>();

  constructor(
    private readonly config: AudioImportConfig,
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly pollIntervalMs = 2500,
    private readonly alternateRecordings?: (title: string) => Promise<DiscoveryCandidate[]>,
  ) {}

  isConfigured(): boolean {
    const { absUrl, absLibraryId, absApiKey } = this.settings();
    return Boolean(absUrl && absLibraryId && absApiKey);
  }

  async close(): Promise<void> {
    this.stop.abort();
    await Promise.allSettled(this.pending.values());
  }

  acquire(key: string, plan: () => Promise<StagedRecording>, update: Update): Promise<string> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = withLibraryStorage(this.stop.signal, update, () => this.publish(key, plan, update)).finally(() => this.pending.delete(key));
    this.pending.set(key, operation);
    return operation;
  }

  async verifyForListener(key: string, itemId: string, token: string): Promise<boolean> {
    const { absUrl, absLibraryId } = this.settings();
    if (!absUrl || !absLibraryId) return false;
    const publication = await this.readPublication(key);
    return !!publication && await this.matches(new AbsClient(absUrl, absLibraryId), token, absLibraryId,
      itemId, key, publication);
  }

  private async readPublication(key: string): Promise<Publication | null> {
    if (!/^[a-z0-9-]{1,150}$/.test(key)) throw new Error('Invalid audio publication name.');
    const directory = path.join(this.config.targetDirectory, key);
    const entry = await lstat(directory).catch(absent);
    if (!entry) return null;
    if (!entry.isDirectory()) throw new Error('The recording publication path is occupied.');
    const publication = JSON.parse(await readFile(path.join(directory, provenance), 'utf8')) as Publication & { key: string };
    if (publication.key !== key || !publication.tracks.length || !publication.chapters.length) {
      throw new Error('The publication does not match the selected recording.');
    }
    return publication;
  }

  private async matches(abs: AbsClient, token: string, libraryId: string, itemId: string, key: string,
    publication: Publication): Promise<boolean> {
    const { id, libraryId: actualLibrary, path: itemPath, session, trackPaths } =
      await abs.getAudioManifest(token, itemId, this.lookupSignal());
    const expectedPath = path.posix.join(this.config.absTargetDirectory, key);
    return id === itemId && actualLibrary === libraryId && itemPath === expectedPath &&
      orderedSource(session, 0) && trackPaths.length === publication.tracks.length &&
      publication.tracks.every(({ file, duration }, index) =>
        trackPaths[index] === path.posix.join(expectedPath, file) &&
        matchingDuration(session.tracks[index].duration, duration)) &&
      session.chapters.length === publication.chapters.length &&
      publication.chapters.every(({ title, start, end }, index) => {
        const actual = session.chapters[index];
        return title === actual.title && matchingDuration(start, actual.start) && matchingDuration(end, actual.end);
      });
  }

  private lookupSignal(): AbortSignal {
    return AbortSignal.any([this.stop.signal, AbortSignal.timeout(15_000)]);
  }

  private async publish(key: string, plan: () => Promise<StagedRecording>, update: Update): Promise<string> {
    if (!this.isConfigured()) throw new Error('Audio import is unavailable.');
    const { absUrl, absLibraryId, absApiKey } = this.settings();
    const abs = new AbsClient(absUrl, absLibraryId);
    const signal = this.stop.signal;
    const targetPath = path.posix.resolve(this.config.absTargetDirectory);
    const library = await abs.getLibrary(absApiKey, absLibraryId, this.lookupSignal());
    if (library.id !== absLibraryId || library.mediaType !== 'book' ||
      !library.folders.some((folder) => {
        const root = folder.path ?? folder.fullPath;
        return root && path.posix.isAbsolute(root) && within(root, targetPath);
      })) throw new Error('The target directory is outside the selected audiobook library.');

    const publication = await this.readPublication(key) ?? await this.stage(key, await plan(), update);
    update({ status: 'processing', progress: 100, message: 'Waiting for Audiobookshelf to import the complete recording…' });
    const itemPath = path.posix.join(targetPath, key);
    const deadline = Date.now() + 10 * 60_000;
    let scanAt = 0;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const items = await abs.getLibraryItems(absApiKey, 500, this.lookupSignal()).catch(() => []);
      const exact = items.filter((item) => item.path === itemPath);
      if (exact.length === 1 && await this.matches(abs, absApiKey, absLibraryId, exact[0].id, key, publication)
        .catch(() => false)) return exact[0].id;
      if (Date.now() >= scanAt) {
        await abs.triggerScan(absApiKey, this.lookupSignal());
        scanAt = Date.now() + 30_000;
      }
      await delay(this.pollIntervalMs, undefined, { signal });
    }
    throw new AcquisitionError('Audiobookshelf has not indexed the complete recording.');
  }

  private async stage(key: string, recording: StagedRecording, update: Update): Promise<Publication> {
    const signal = this.stop.signal;
    const [stageRoot, targetRoot] = await Promise.all([
      realpath(this.config.stagingDirectory), realpath(this.config.targetDirectory),
    ]);
    if (within(stageRoot, targetRoot) || within(targetRoot, stageRoot)) {
      throw new Error('Audio work and target directories must be separate.');
    }
    if ((await stat(stageRoot)).dev !== (await stat(targetRoot)).dev) {
      throw new Error('Audio work and target directories must share a filesystem.');
    }
    if (!recording.files.length || recording.files.length > 1000) throw new Error('Invalid audio file count.');

    return withPublicationDraft(path.join(stageRoot, 'audiostream-'), async (draft) => {
      const publication: Publication = { tracks: [], chapters: [] };
      const observedNarrators = new Set<string>();
      const taggedCredits = new Set<string>();
      let numberedAlbum = recording.files.length > 1;
      let offset = 0;
      for (const [index, source] of recording.files.entries()) {
        signal.throwIfAborted();
        const number = index + 1;
        const file = `${String(number).padStart(6, '0')}${source.extension}`;
        update({ status: 'downloading', progress: Math.floor(100 * index / recording.files.length),
          message: `Downloading audio file ${number} of ${recording.files.length}…` });
        const { duration, chapters, credits, tagged, tags } = await this.transfer(source, draft, file, number, recording.verifyNarrators ? recording.metadata.narrators : undefined, recording.metadata.authors);
        const disc = /^(\d+)\s*[-/]\s*(\d+)$/.exec(tags.title ?? '');
        const album = (tags.album ?? '').replace(/^\[[^\]]+\]\s*/, '');
        numberedAlbum &&= normalizeKey(album) === normalizeKey(recording.metadata.title) &&
          Number(disc?.[1]) === number && Number(disc?.[2]) === recording.files.length;
        for (const name of tagged) taggedCredits.add(normalizeKey(name));
        for (const name of credits) observedNarrators.add(name);
        publication.tracks.push({ file, duration });
        for (const chapter of chapters.length ? chapters : [{ title: `Part ${number}`, start: 0, end: duration }]) {
          publication.chapters.push({
            id: publication.chapters.length,
            title: source.workTitle ? source.workTitle + ' — ' + chapter.title : chapter.title,
            start: offset + chapter.start,
            end: offset + chapter.end,
          });
        }
        offset += duration;
      }
      const metadata = { ...recording.metadata };
      const exactCast = metadata.narrators.length > 0 && metadata.narrators.every(name => taggedCredits.has(normalizeKey(name)));
      const runtimeMatches = recording.minutes === null || matchesCatalogRuntime(offset, recording.minutes) ||
        (numberedAlbum && Math.abs(offset - recording.minutes * 60) <= recording.minutes * 60 * 0.03) ||
        (exactCast && metadata.asin && await matchesThroughFinalChapter(this.settings(), metadata.asin, offset, publication.chapters, signal).catch(() => false));
      if (!runtimeMatches) {
        const candidates = recording.verifyNarrators && this.alternateRecordings
          ? await this.alternateRecordings(metadata.title) : [];
        const spoken = languageCode(metadata.language);
        const alternates = candidates.filter(({ book }) => normalizeKey(book.title) === normalizeKey(metadata.title) &&
          metadata.authors.every(author => book.authors.some(name => normalizeKey(author) === normalizeKey(name))))
          .flatMap(({ book }) => book.editions).filter(edition =>
            !!edition.minutes && matchesCatalogRuntime(offset, edition.minutes) &&
            edition.isGraphicAudio === Boolean(recording.graphicAudio) &&
            (!spoken || !edition.language || languageCode(edition.language) === spoken) &&
            !(recording.abridged === false && !edition.isUnabridged &&
              (edition.abridgmentKnown || offset < (recording.minutes ?? 0) * 60)));
        const credited = alternates.find(edition => edition.narrators.length > 0 &&
          edition.narrators.every(name => taggedCredits.has(normalizeKey(name))));
        if (!alternates.length) throw new RecordingMismatch('The audio duration does not match an identified recording of this book.');
        // A verified same-work release can omit cast tags. Runtime establishes a
        // compatible performance but cannot establish a specific narrator or ASIN.
        metadata.narrators = credited?.narrators ?? [...observedNarrators];
        metadata.asin = credited?.asins.length === 1 ? credited.asins[0] : undefined;
        metadata.publisher = credited?.publisher;
      } else if (recording.verifyNarrators) {
        const names = [...observedNarrators];
        const normalized = names.map(normalizeKey);
        if (!names.length || names.length !== metadata.narrators.length || !metadata.narrators.every(name => normalized.includes(normalizeKey(name)))) {
          metadata.narrators = names;
          delete metadata.asin;
          delete metadata.publisher;
        }
      }
      update({ status: 'processing', progress: 100, message: 'Publishing the verified recording…' });
      const coverPath = path.join(draft, 'cover.jpg');
      if (metadata.asin && !await stat(coverPath).catch(absent)) {
        const image = await editionCover(metadata.asin, signal).catch(() => null);
        if (image) await writeFile(coverPath, image);
      }
      await writeFile(path.join(draft, 'metadata.json'), JSON.stringify({
        ...metadata, chapters: publication.chapters,
      }));
      await writeFile(path.join(draft, provenance), JSON.stringify({ key, ...publication }));
      return await movePublication(draft, path.join(targetRoot, key), signal,
        () => this.readPublication(key), 'The recording could not be published.');
    });
  }

  private async transfer(source: StagedAudioFile, draft: string, file: string, number: number, narrators: string[] | undefined, authors: string[]) {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(30 * 60_000)]);
    if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0 || source.bytes > 8 * 1024 ** 3) {
      throw new Error('Invalid audio file size.');
    }
    const input = path.join(draft, 'source');
    const output = path.join(draft, file);
    const response = await source.open(signal);
    const declared = response.headers.get('Content-Length');
    if (response.status !== 200 || !response.body || (declared !== null && Number(declared) !== source.bytes)) {
      await response.body?.cancel();
      throw new AcquisitionError('Could not retrieve the complete audio file.');
    }
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > source.bytes) callback(new Error('Audio exceeds its manifest size.'));
        else callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), limit, createWriteStream(input, { flags: 'wx' }), { signal });
    if (bytes !== source.bytes) throw new AcquisitionError('The audio transfer was incomplete.');
    const probe = ['-v', 'error', '-protocol_whitelist', 'file', '-of', 'json'];
    const demuxer = demuxers[source.extension];
    const { stdout } = await run('ffprobe', [
      ...probe, '-f', demuxer, '-show_chapters', '-show_entries', 'format=duration:format_tags=album,title,narrator,performer,composer,artist,album_artist,comment:stream=index:stream_disposition=attached_pic', input,
    ], { signal });
    const media = JSON.parse(stdout) as {
      format: { duration: string; tags?: Record<string, string> };
      streams?: { index: number; disposition?: {attached_pic?: number} }[];
      chapters?: { start_time: string; end_time: string; tags?: { title?: string } }[];
    };
    const tags = Object.fromEntries(Object.entries(media.format.tags ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    const split = (value?: string) => (value ?? '').split(/[;,]/).map(name => name.trim()).filter(Boolean);
    const explicit = tags.narrator || tags.performer || /(?:^|\n)(?:narrated|read) by:\s*([^\r\n]+)/i.exec(tags.comment ?? '')?.[1];
    const writerNames = new Set(authors.map(normalizeKey));
    const tagged = explicit ? split(explicit) : [...split(tags.composer), ...split(tags.album_artist), ...split(tags.artist)]
      .filter(name => !writerNames.has(normalizeKey(name)));
    const embedded = tagged.map(normalizeKey);
    const credits = explicit ? split(explicit) : (narrators ?? []).filter(name => embedded.includes(normalizeKey(name)));
    const artwork = media.streams?.find(stream => stream.disposition?.attached_pic === 1);
    if (artwork && !await stat(path.join(draft, 'cover.jpg')).catch(absent)) {
      const coverPath = path.join(draft, 'cover.jpg');
      try {
        await run('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer,
          '-i', input, '-map', '0:' + artwork.index, '-frames:v', '1', '-vf',
          'scale=1000:1000:force_original_aspect_ratio=decrease', coverPath], {signal});
      } catch {
        await unlink(coverPath).catch(absent);
        signal.throwIfAborted();
      }
    }
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', demuxer, '-i', input,
      '-map', '0:a:0', '-c', 'copy', '-map_chapters', '-1', '-map_metadata', '-1',
      '-metadata', `track=${number}`, '-metadata', 'disc=1', output,
    ], { signal });
    await unlink(input);
    const result = await run('ffprobe', [...probe, '-show_entries', 'format=duration', output], { signal });
    const duration = Number((JSON.parse(result.stdout) as typeof media).format.duration);
    if (!Number.isFinite(duration) || duration <= 0 || !matchingDuration(duration, Number(media.format.duration))) {
      throw new Error('Audio duration could not be verified.');
    }
    let lastEnd = 0;
    const chapters: { title: string; start: number; end: number }[] = [];
    for (const [index, chapter] of (media.chapters ?? []).entries()) {
      const start = Number(chapter.start_time);
      const end = Math.min(Number(chapter.end_time), duration);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < lastEnd || end <= start) {
        // The verified audio file supplies its own boundary if its optional markers are malformed.
        chapters.length = 0;
        break;
      }
      lastEnd = end;
      chapters.push({ title: chapter.tags?.title || `Chapter ${index + 1}`, start, end });
    }
    return { duration, chapters, credits, tagged, tags };
  }
}
