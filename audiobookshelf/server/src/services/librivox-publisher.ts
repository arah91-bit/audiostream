import { withLibraryStorage } from './library-storage.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { GrabJob } from '@audiostream/shared';
import { AbsClient } from '../clients/abs.js';
import type { LibrivoxClient, LibrivoxProject } from '../clients/librivox.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';
import type { LibrivoxImportConfig } from '../config.js';
import { matchingDuration, orderedSource, within } from './multipart-publisher.js';
import { movePublication, withPublicationDraft } from './publication-directory.js';

const run = promisify(execFile);
const provenance = '.audiostream-publication.json';
const maxSectionBytes = 512 * 1024 * 1024;
type Update = (patch: Partial<GrabJob>) => void;

interface Publication {
  recordingId: string;
  tracks: { file: string; duration: number }[];
}

function absent(error: NodeJS.ErrnoException): null {
  if (error.code === 'ENOENT') return null;
  throw error;
}

function downloadUrl(input: string | URL): URL {
  const url = new URL(input);
  if (url.protocol === 'http:') url.protocol = 'https:';
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
    (url.hostname !== 'archive.org' && !url.hostname.endsWith('.archive.org') &&
      url.hostname !== 'librivox.org' && !url.hostname.endsWith('.librivox.org'))) {
    throw new Error('LibriVox linked an unsupported audio host.');
  }
  return url;
}

async function fetchSection(input: string, signal: AbortSignal): Promise<Response> {
  let url = downloadUrl(input);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetch(url, { redirect: 'manual', signal });
    const location = response.headers.get('Location');
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel();
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      url = downloadUrl(new URL(location, url));
      continue;
    }
    throw new Error(`LibriVox section download failed (HTTP ${response.status}).`);
  }
  throw new Error('LibriVox section download redirected too many times.');
}

export class LibrivoxPublisher {
  private readonly stop = new AbortController();
  private readonly pending = new Set<Promise<string>>();
  private publicationName(recordingId: string) {
    return `audiostream-librivox-${recordingId}`;
  }

  constructor(
    private readonly client: LibrivoxClient,
    private readonly config: LibrivoxImportConfig,
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly pollIntervalMs = 2500,
    private readonly warn: (error: unknown) => void,
  ) {}

  isConfigured() {
    const { librivoxEnabled, absUrl, absLibraryId, absApiKey } = this.settings();
    return librivoxEnabled === 'true' && Boolean(absUrl && absLibraryId && absApiKey);
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.pending);
  }

  async verifyForListener(recordingId: string, itemId: string, token: string): Promise<boolean> {
    const { absUrl, absLibraryId } = this.settings();
    const dir = this.publicationName(recordingId);
    if (!absUrl || !absLibraryId) return false;
    const publication = await this.readPublication(dir, recordingId);
    return !!publication && await this.matches(new AbsClient(absUrl, absLibraryId), token, absLibraryId,
      itemId, dir, publication);
  }

  acquire(recordingId: string, update: Update): Promise<string> {
    const operation = withLibraryStorage(this.stop.signal, update, () => this.publish(recordingId, update));
    this.pending.add(operation);
    const remove = () => this.pending.delete(operation);
    void operation.then(remove, (error: unknown) => {
      remove();
      if (!this.stop.signal.aborted) this.warn(error);
    });
    return operation;
  }

  async acquireWork(id: string, candidate: DiscoveryCandidate, update: Update): Promise<string | null> {
    if (!this.isConfigured()) return null;
    return withLibraryStorage(this.stop.signal, update, () => this.publishWork(id, candidate, update));
  }

  private async publishWork(id: string, candidate: DiscoveryCandidate, update: Update) {
    const signal = this.stop.signal;
    if (await this.readPublication(this.publicationName(id), id)) return this.publish(id, update);
    const settings = this.settings();
    const asin = candidate.book.defaultEdition.primaryAsin;
    let chapters: string[] = [];
    if (settings.audnexusEnabled === 'true' && /^[A-Z0-9]{10}$/.test(asin)) {
      try {
        const url = new URL(settings.audnexusUrl.replace(/\/$/, '') + '/books/' + asin + '/chapters');
        url.searchParams.set('region', 'us');
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
        if (response.ok) {
          const data = await response.json();
          if (data.asin === asin && data.isAccurate === true && Array.isArray(data.chapters) &&
              data.chapters.every((ch: {title?: string}) => typeof ch?.title === 'string')) {
            chapters = data.chapters.map((ch: {title: string}) => ch.title)
              .filter((title: string) => !/^(?:opening|end|closing) credits$/i.test(title));
          }
        } else await response.body?.cancel();
      } catch { signal.throwIfAborted(); }
    }
    const project = await this.client.findWork(candidate, chapters, signal).catch(error => {
      signal.throwIfAborted();
      this.warn(error);
      return null;
    });
    if (!project) return null;
    return this.publish(id, update, project);
  }

  private async readPublication(dir: string, recordingId: string): Promise<Publication | null> {
    const directory = path.join(this.config.targetDirectory, dir);
    const file = await lstat(directory).catch(absent);
    if (!file) return null;
    if (!file.isDirectory()) throw new Error('The LibriVox publication path is occupied.');
    const publication = JSON.parse(await readFile(path.join(directory, provenance), 'utf8')) as Publication;
    if (publication.recordingId !== recordingId || !publication.tracks.length) {
      throw new Error('The LibriVox publication does not match the selected recording.');
    }
    return publication;
  }

  private async matches(abs: AbsClient, token: string, libraryId: string, itemId: string, dir: string,
    publication: Publication): Promise<boolean> {
    const { id, libraryId: actualLibrary, path: itemPath, session, trackPaths } =
      await abs.getAudioManifest(token, itemId, AbortSignal.any([this.stop.signal, AbortSignal.timeout(15_000)]));
    const expectedPath = path.posix.join(this.config.absTargetDirectory, dir);
    return id === itemId && actualLibrary === libraryId && itemPath === expectedPath &&
      orderedSource(session, 0) && trackPaths.length === publication.tracks.length &&
      publication.tracks.every(({ file, duration }, index) =>
        trackPaths[index] === path.posix.join(expectedPath, file) &&
        matchingDuration(session.tracks[index].duration, duration));
  }

  private async publish(recordingId: string, update: Update, selected?: LibrivoxProject): Promise<string> {
    if (!this.isConfigured()) throw new Error('LibriVox import is unavailable.');
    const { absUrl, absLibraryId, absApiKey } = this.settings();
    const abs = new AbsClient(absUrl, absLibraryId);
    const signal = this.stop.signal;
    const dir = this.publicationName(recordingId);
    let publication = await this.readPublication(dir, recordingId);
    if (!publication) {
      const library = await abs.getLibrary(absApiKey, absLibraryId, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      const targetFolder = path.posix.resolve(this.config.absTargetDirectory);
      if (library.id !== absLibraryId || library.mediaType !== 'book' ||
        !library.folders.some((folder) => {
          const root = folder.path ?? folder.fullPath;
          return root && path.posix.isAbsolute(root) && within(root, targetFolder);
        })) throw new Error('The LibriVox target directory is outside the selected audiobook library.');
      const project = selected ?? await this.client.getProject(recordingId, signal);
      publication = await this.stageAndPublish(project, recordingId, dir, update);
    }

    update({ status: 'processing', progress: 100, message: 'Waiting for Audiobookshelf to import the complete recording…' });
    const itemPath = path.posix.join(this.config.absTargetDirectory, dir);
    const deadline = Date.now() + 10 * 60_000;
    let scanAt = 0;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const lookup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const items = await abs.getLibraryItems(absApiKey, 500, lookup).catch(() => []);
      const exact = items.filter((item) => item.path === itemPath);
      if (exact.length === 1 && await this.matches(abs, absApiKey, absLibraryId, exact[0].id, dir, publication).catch(() => false)) {
        return exact[0].id;
      }
      if (Date.now() >= scanAt) {
        await abs.triggerScan(absApiKey, lookup);
        scanAt = Date.now() + 30_000;
      }
      await delay(this.pollIntervalMs, undefined, { signal });
    }
    throw new Error('Audiobookshelf has not indexed the complete LibriVox recording. Play again to retry the import.');
  }

  private async stageAndPublish(project: LibrivoxProject, recordingId: string, dir: string,
    update: Update): Promise<Publication> {
    const signal = this.stop.signal;
    const [stageRoot, targetRoot] = await Promise.all([
      realpath(this.config.stagingDirectory), realpath(this.config.targetDirectory),
    ]);
    if (within(stageRoot, targetRoot) || within(targetRoot, stageRoot)) {
      throw new Error('LibriVox work and target directories must be separate.');
    }
    if ((await stat(stageRoot)).dev !== (await stat(targetRoot)).dev) {
      throw new Error('LibriVox work and target directories must share a filesystem.');
    }

    const fingerprint = createHash('sha256').update(JSON.stringify(project.sections)).digest('hex');
    const stage = path.join(stageRoot, `${dir}-${fingerprint}`);
    await mkdir(stage, { recursive: true, mode: 0o700 });
    return withPublicationDraft(path.join(stageRoot, 'librivox-'), async (draft) => {
      const publication: Publication = { recordingId, tracks: [] };
      try {
        for (const [index, section] of project.sections.entries()) {
          signal.throwIfAborted();
          update({ status: 'downloading', progress: Math.floor(100 * index / project.sections.length),
            message: `Downloading section ${index + 1} of ${project.sections.length}…` });
          const number = index + 1;
          const file = `${String(number).padStart(6, '0')}.mp3`;
          const stagedFile = path.join(stage, file);
          const draftFile = path.join(draft, file);
          if (!await lstat(stagedFile).catch(absent)) {
            await this.download(section.url, number, draft, draftFile);
            await this.duration(draftFile);
            await link(draftFile, stagedFile).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error;
            });
            await unlink(draftFile);
          }
          await link(stagedFile, draftFile);
          publication.tracks.push({ file, duration: await this.duration(draftFile) });
        }

        update({ status: 'processing', progress: 100, message: 'Importing the ordered LibriVox recording…' });
        const { book, language } = project.candidate;
        await writeFile(path.join(draft, 'metadata.json'), JSON.stringify({
          title: book.defaultEdition.title,
          authors: book.authors,
          narrators: book.defaultEdition.narrators,
          publisher: 'LibriVox',
          language,
        }));
        await writeFile(path.join(draft, provenance), JSON.stringify(publication));
        const published = await movePublication(draft, path.join(targetRoot, dir), signal,
          () => this.readPublication(dir, recordingId), 'LibriVox publication could not be moved to the Audiobookshelf directory.');
        await rm(stage, { recursive: true, force: true }).catch(this.warn);
        return published;
      } catch (error) {
        const published = await this.readPublication(dir, recordingId);
        if (published) return published;
        throw error;
      }
    });
  }

  private async download(url: string, number: number, draft: string, output: string) {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(15 * 60_000)]);
    const input = path.join(draft, 'source');
    const response = await fetchSection(url, signal);
    const length = Number(response.headers.get('Content-Length') ?? 0);
    if (length > maxSectionBytes) {
      await response.body!.cancel();
      throw new Error('LibriVox section exceeds the size limit.');
    }
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxSectionBytes) callback(new Error('LibriVox section exceeds the size limit.'));
        else callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), limit, createWriteStream(input, { flags: 'wx' }), { signal });
    if (!bytes || (length && length !== bytes)) throw new Error('LibriVox section download was incomplete.');
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', 'mp3', '-i', input,
      '-map', '0:a:0', '-c', 'copy', '-map_chapters', '-1', '-map_metadata', '-1',
      '-metadata', `track=${number}`, '-metadata', 'disc=1', output,
    ], { signal });
    await unlink(input);
  }

  private async duration(file: string): Promise<number> {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
    ], { signal: this.stop.signal });
    const duration = Number(stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('LibriVox section contains no playable audio.');
    return duration;
  }
}
