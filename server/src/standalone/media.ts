import { randomUUID } from 'node:crypto';
import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AudioTrack, Chapter, PlaybackSession } from '@audiostream/shared';
import {
  mapAbsItem, normalizeAbsMetadata, type AbsRawItem, type AbsRawMetadata,
} from '../clients/abs.js';
import { extractPartInfo, normalizeKey, stripReleaseNoise } from '../services/grouping.js';
import { digest, embeddedCover, inspect, mimeType, probe, serve, type MediaFile } from './media-files.js';
import { loadAlignment } from './alignment.js';

type LegacyTrack = { filename: string; ino: string; size?: number };
type Binding = { id: string; tracks: LegacyTrack[]; metadata?: AbsRawMetadata; chapters?: Chapter[] };
type Entry = {
  item: AbsRawItem;
  duration: number;
  chapters: Chapter[];
  tracks: AudioTrack[];
  files: Map<string, MediaFile>;
  cover?: MediaFile;
  artwork?: number;
  ebooks: MediaFile[];
  alignment?: Awaited<ReturnType<typeof loadAlignment>>;
  added: number;
};
type Report = { items: number; errors: string[] };
const natural = new Intl.Collator('en', { numeric: true });
const stem = (file: string) => basename(file, extname(file));
const missing = () => new Response(null, { status: 404 });

function validatePath(path: string) {
  if (!path || path.includes('\\') || path.includes('\0') || path.split('/').some(p => !p || p.startsWith('.'))) {
    throw new Error('Expected a relative library path');
  }
}

async function inventory(root: string, path = '.', directories = new Map<string, string[]>()) {
  const entries = await readdir(join(root, path), { withFileTypes: true });
  const files: string[] = [];
  directories.set(path, files);
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) await inventory(root, join(path, entry.name), directories);
    if (entry.isFile()) files.push(join(path, entry.name));
  }
  files.sort(natural.compare);
  return directories;
}

function metadataOf(tags: Record<string,string>, fallback: string, multiple: boolean, sidecar: AbsRawMetadata) {
  const names = (values?: { name?: string }[]) =>
    values?.map(a => typeof a === 'string' ? { name: a } : a);
  const data: AbsRawMetadata = {
    title: tags.album || (!multiple && tags.title) || fallback,
    authorName: tags.album_artist || tags.artist || tags.author,
    narratorName: tags.narrator || tags.composer,
    asin: tags.asin || tags.audible_asin,
    description: tags.description || tags.comment,
    genres: tags.genre?.split(';'),
    seriesName: tags.series ? tags.series + (tags.series_part ? ' #' + tags.series_part : '') : undefined,
    publishedDate: tags.date,
    publisher: tags.publisher,
    ...sidecar,
    authors: names(sidecar.authors),
  };
  // Older metadata.json exports use a string list for series.
  if (Array.isArray(data.series) && data.series.every(value => typeof value === 'string')) {
    data.seriesName = data.series.join(', ');
    delete data.series;
  }
  const normalized = normalizeAbsMetadata(data);
  return {
    ...data, title: normalized.title, authorName: normalized.authorName,
    narratorName: normalized.narratorName, seriesName: normalized.seriesName,
  };
}

/** The caller authorizes the listener before accessing this shared library. */
export class LocalMedia {
  private entries?: Map<string, Entry>;
  private nonExplicit?: ReadonlySet<string>;
  private inFlight?: Promise<Report>;

  constructor(private readonly root: string, private readonly db: DatabaseSync) {
    if (!root.trim()) throw new Error('Configure an audiobook directory');
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_audio_probes (
        path TEXT PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_audio_digests (
        revision TEXT PRIMARY KEY, digest TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS imported_artwork (
        item TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_audio_bindings (
        path TEXT PRIMARY KEY, item_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL
      );
    `);
  }

  /** A binding is all-or-nothing. A conflicting import must never take over a listener's progress. */
  bindLegacyItem(path: string, id: string, tracks: LegacyTrack[], metadata?: AbsRawMetadata, chapters?: Chapter[]): void {
    if (path !== '.') validatePath(path);
    const validId = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);
    if (!validId(id) || id.startsWith('local-') || !tracks.length ||
        tracks.some(t => !validId(t.ino)) ||
        new Set(tracks.map(t => t.filename)).size !== tracks.length ||
        new Set(tracks.map(t => t.ino)).size !== tracks.length) {
      throw new Error('Invalid item or duplicate track identifier');
    }
    for (const t of tracks) validatePath(t.filename);
    const binding = JSON.stringify({ id, tracks, metadata, chapters });
    const existing = this.db.prepare('SELECT path, item_id, data FROM local_audio_bindings WHERE path=? OR item_id=?')
      .get(path,id);
    if (existing) {
      if (existing.path !== path || existing.item_id !== id || existing.data !== binding) {
        throw new Error('Conflicting item mapping for ' + path);
      }
      return;
    }
    this.db.prepare('INSERT INTO local_audio_bindings VALUES (?,?,?)').run(path, id, binding);
    this.entries = undefined;
    this.nonExplicit = undefined;
  }

  scan(): Promise<Report> {
    this.inFlight ??= this.index().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async index(): Promise<Report> {
    const root = await realpath(this.root);
    const folders = await inventory(root);
    const bindings = new Map(this.db.prepare('SELECT path, data FROM local_audio_bindings').all()
      .map(row => [String(row.path), JSON.parse(String(row.data)) as Binding]));
    const legacyGroups = new Map<string, string>();
    for (const [key, binding] of bindings) {
      const folder = folders.has(key) ? key : dirname(key);
      for (const track of binding.tracks) {
        const path = join(folder, track.filename);
        if (legacyGroups.has(path)) throw new Error('A track belongs to multiple imported items');
        legacyGroups.set(path, key);
      }
    }
    const groups = new Map<string, string[]>();
    for (const [dir, files] of folders) {
      for (const path of files) {
        if (!mimeType(path).startsWith('audio/')) continue;
        // One folder per book, with optional CD/Disc subfolders. Loose files
        // at the root are independent books unless an import maps the root.
        let group = dir;
        if (legacyGroups.has(path)) group = legacyGroups.get(path)!;
        else if (!bindings.has(dir)) {
          if (dir === '.') group = path;
          else if (/^(cd|dis[ck])\s*[-_. ]?\d+$/i.test(basename(dir))) group = dirname(dir);
        }
        const tracks = groups.get(group) ?? [];
        tracks.push(path);
        groups.set(group, tracks);
      }
    }

    const entries = new Map<string, Entry>();
    const errors: string[] = [];
    for (const [key, paths] of groups) {
      const binding = bindings.get(key);
      const loose = !folders.has(key);
      const dir = loose ? dirname(key) : key;
      try {
        if (binding) {
          const ordered = binding.tracks.map(t => join(dir, t.filename));
          if (paths.length !== ordered.length || !ordered.every(p => paths.includes(p)) ||
              (loose && (paths.length !== 1 || paths[0] !== key))) {
            throw new Error('Track inventory differs from the imported edition');
          }
          paths.splice(0, paths.length, ...ordered);
        } else paths.sort(natural.compare);

        const id = binding?.id ?? 'local-' + digest(key);
        if (entries.has(id)) throw new Error('Duplicate library item identifier');
        const related = (folders.get(dir) ?? []).filter(p => !loose || stem(p) === stem(key));
        const entry = await this.indexBook(root, id, paths, related, binding,
          loose ? stem(key) : basename(key));
        const alignment = related.find(p => basename(p) === 'alignment.json');
        if (alignment) {
          try {
            entry.alignment = await loadAlignment(this.db, await inspect(root, alignment),
              id, entry.duration, [...entry.files.values()]);
          } catch {
            errors.push(key + ': Ignored invalid or mismatched alignment.json');
          }
        }
        entries.set(id, entry);
      } catch (error) {
        const detail = error instanceof Error && !('code' in error) ? error.message : 'Could not read or probe media';
        errors.push(key + ': ' + detail);
      }
    }
    for (const key of bindings.keys()) {
      if (!groups.has(key)) errors.push(key + ': Missing imported item');
    }
    // Readers continue using the previous snapshot until the walk completes.
    this.entries = new Map([...entries].sort((a,b) => b[1].added - a[1].added));
    this.nonExplicit = undefined;
    return { items: entries.size, errors };
  }

  private async indexBook(root: string, id: string, paths: string[], related: string[],
    binding: Binding | undefined, fallback: string): Promise<Entry> {
    const files = new Map<string, MediaFile>();
    const tracks: AudioTrack[] = [];
    const chapters: Chapter[] = [];
    let duration = 0;
    let first: Awaited<ReturnType<typeof probe>> | undefined;
    for (const [i, path] of paths.entries()) {
      const file = await inspect(root, path);
      const size = binding?.tracks[i].size;
      if (size !== undefined && size !== file.size) throw new Error('File size mismatch for imported recording');
      const info = await probe(this.db, file);
      first ??= info;
      const ino = binding?.tracks[i].ino ?? digest(path);
      files.set(ino, file);
      tracks.push({
        index: i + 1, ino, sizeBytes: file.size, duration: info.duration, startOffset: duration,
        mimeType: mimeType(path), streamUrl: '/api/player/stream/' + id + '/' + ino,
      });
      const segments = info.chapters.length ? info.chapters :
        [{ start: 0, end: info.duration, title: info.tags.title || stem(path) }];
      for (const segment of segments) {
        chapters.push({ id: chapters.length, start: duration + segment.start, end: duration + segment.end,
          title: segment.title || 'Chapter ' + (chapters.length + 1) });
      }
      duration += info.duration;
    }
    if (binding?.chapters?.length) {
      chapters.length = 0;
      for (const chapter of binding.chapters) {
        if (!Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) ||
            chapter.start < 0 || chapter.start >= duration || chapter.end > duration + 1 ||
            chapter.end <= chapter.start || typeof chapter.title !== 'string' ||
            chapter.start < (chapters.at(-1)?.start ?? 0)) {
          throw new Error('Invalid chapter in imported recording');
        }
        chapters.push({ ...chapter, end: Math.min(duration, chapter.end) });
      }
    }
    const meta = related.find(p => basename(p).toLowerCase() === 'metadata.json');
    let sidecar: AbsRawMetadata = {};
    if (meta) {
      const file = await inspect(root, meta);
      if (file.size > 4 * 1024 * 1024) throw new Error('Oversized metadata.json');
      sidecar = await (await serve(file)).json();
    }
    const metadata = metadataOf(first!.tags, fallback, paths.length > 1, { ...binding?.metadata, ...sidecar });
    // Never let a stale sidecar downgrade an explicit source classification.
    // Missing or malformed labels stay unclassified for restricted listeners.
    if (binding?.metadata?.explicit === true || sidecar.explicit === true) metadata.explicit = true;
    const images = related.filter(p => mimeType(p).startsWith('image/'));
    const cover = images.find(p => /^(cover|folder|front)$/i.test(stem(p))) ?? images[0];
    const ebooks = related.filter(p => /\.(epub|pdf)$/i.test(p));
    return {
      item: { id, media: { duration, metadata } }, duration, chapters, files, tracks,
      added: Math.max(...[...files.values()].map(file => file.mtime)),
      cover: cover ? await inspect(root, cover) : undefined,
      artwork: first!.artwork,
      ebooks: await Promise.all(ebooks.map(p => inspect(root, p))),
    };
  }

  private async catalog() {
    if (!this.entries) await this.scan();
    return this.entries!;
  }

  private async entry(id: string, allowExplicit: boolean) {
    const entry = (await this.catalog()).get(id);
    return allowExplicit || entry?.item.media?.metadata?.explicit === false ? entry : undefined;
  }

  async canAccess(id: string, allowExplicit: boolean) {
    return !!await this.entry(id, allowExplicit);
  }

  async nonExplicitIds(): Promise<ReadonlySet<string>> {
    if (!this.entries) await this.scan();
    return this.nonExplicit ??= new Set([...this.entries!.values()]
      .filter(entry => entry.item.media?.metadata?.explicit === false).map(entry => entry.item.id));
  }

  async triggerScan(_token: string) {
    return (await this.scan()).errors.length === 0;
  }

  async getLibraryItems(_token: string, limit = 500, allowExplicit = true): Promise<AbsRawItem[]> {
    const entries = [...(await this.catalog()).values()]
      .filter(entry => allowExplicit || entry.item.media?.metadata?.explicit === false);
    return entries.slice(0, limit > 0 ? limit : undefined).map(entry => entry.item);
  }

  async searchLibrary(token: string, query: string, { signal }: { include?: 'series'; signal?: AbortSignal } = {}, allowExplicit = true) {
    const items = await this.getLibraryItems(token, 0, allowExplicit);
    signal?.throwIfAborted();
    const key = normalizeKey(query);
    return items.filter(({media}) => {
      const data = media!.metadata!;
      return [data.title, data.subtitle, data.authorName, data.seriesName, data.asin, data.narratorName,
        data.publisher, ...(data.genres ?? [])]
        .some(value => value && normalizeKey(value).includes(key));
    });
  }

  async findItemByAsinOrTitle(token: string, asin: string, title: string,
    authors: string[] = [], requirePartOne = false, signal?: AbortSignal, allowExplicit = true) {
    const items = await this.getLibraryItems(token, 0, allowExplicit);
    signal?.throwIfAborted();
    const code = asin.trim().toUpperCase();
    const exact = code ? items.filter(i => i.media!.metadata!.asin?.toUpperCase() === code) : [];
    if (exact.length) return exact.length === 1 ? exact[0].id : null;
    const authorKeys = new Set(authors.map(normalizeKey).filter(Boolean));
    const key = normalizeKey(stripReleaseNoise(title));
    if (!key || !authorKeys.size) return null;
    const part = extractPartInfo(title);
    const matches = items.filter(item => {
      const data = normalizeAbsMetadata(item.media!.metadata);
      const candidate = extractPartInfo(data.title);
      return candidate?.partNumber === (requirePartOne ? 1 : part?.partNumber) &&
        (!part || candidate?.totalParts === part.totalParts) &&
        normalizeKey(stripReleaseNoise(data.title)) === key &&
        data.authors.some(a => authorKeys.has(normalizeKey(a)));
    });
    return matches.length === 1 ? matches[0].id : null;
  }

  async getItem(_token: string, id: string, allowExplicit = true) {
    const entry = await this.entry(id, allowExplicit);
    return entry ? mapAbsItem(entry.item) : null;
  }

  async audioTimeline(_token: string, id: string, allowExplicit = true) {
    const entry = await this.entry(id, allowExplicit);
    return entry ? { duration: entry.duration, chapters: entry.chapters } : null;
  }

  alignment(id: string, revision: string) {
    return this.entries?.get(id)?.alignment?.forEbook(revision);
  }

  async startPlayback(_token: string, id: string, _options: {requireChapters?: boolean} = {}, allowExplicit = true): Promise<PlaybackSession> {
    const entry = await this.entry(id, allowExplicit);
    if (!entry) throw new Error('Unknown library item');
    const {title, authorName, authors, narratorName, seriesName, series} =
      normalizeAbsMetadata(entry.item.media!.metadata);
    return {
      sessionId: randomUUID(), libraryItemId: id, title, authorName, authors, narratorName, seriesName, series,
      audioRevision: entry.alignment?.audioRevision,
      coverUrl: '/api/covers/' + id, duration: entry.duration, currentTime: 0,
      tracks: entry.tracks, chapters: entry.chapters,
    };
  }

  async fetchAudioStream(_token: string, id: string, ino: string, range?: string, ifRange?: string, allowExplicit = true) {
    const file = (await this.entry(id, allowExplicit))?.files.get(ino);
    return file ? serve(file, range, ifRange).catch(missing) : missing();
  }

  async fetchAttachedEbook(_token: string, id: string, title: string, allowExplicit = true) {
    const entry = await this.entry(id, allowExplicit);
    if (!entry) return null;
    const matches = entry.ebooks.filter(file => normalizeKey(stem(file.path)) === normalizeKey(title));
    const epubs = (matches.length ? matches : entry.ebooks).filter(file => /\.epub$/i.test(file.path));
    const candidates = epubs.length ? epubs : matches;
    return candidates.length === 1 ? serve(candidates[0]) : null;
  }

  async fetchCover(_token: string, id: string, allowExplicit = true) {
    const entry = await this.entry(id, allowExplicit);
    if (entry?.cover) return serve(entry.cover).catch(missing);
    if (entry) {
      const cover = this.db.prepare('SELECT mime,bytes FROM imported_artwork WHERE item=?').get(id);
      if (cover?.bytes instanceof Uint8Array) return new Response(new Uint8Array(cover.bytes),{
        headers:{ 'content-type':String(cover.mime) },
      });
    }
    if (entry && entry.artwork !== undefined) {
      return embeddedCover(entry.files.get(entry.tracks[0].ino)!, entry.artwork).catch(missing);
    }
    return missing();
  }
}
