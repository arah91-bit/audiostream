import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, EbookChapter, Edition } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { EbookIndexers } from './ebook-indexers.js';
import { validateEbook, type EbookFile } from './ebook-files.js';
import { ebookMatch } from './ebook-releases.js';
import { audioParts, partParagraphs, sliceRecording, volumeId, type AudioPart } from './ebook-parts.js';
import { normalizeEbookBook, speechEbookQuery, isAudioAdaptation } from './ebook-query.js';
import { packageStory, verifyAlignment, verifyFlexibleAlignment, verifyStory } from './ebook-alignment.js';
import { referenceVolume } from './ebook-reference.js';
import { normalizeKey } from './grouping.js';
import { passageRange, recordingRevision, withAudioEndpoints, type PassageAnchor } from './passage-map.js';

export type Manifest = Awaited<ReturnType<AbsClient['getAudioManifest']>>;
export interface SpeechMatch {
  file: EbookFile;
  anchors: PassageAnchor[];
}
export interface Companion {
  file: EbookFile;
  source: string;
  anchors?: PassageAnchor[];
  part?: AudioPart;
  total?: number;
  ordinal?: number;
  authors?: string[];
}
export interface Candidate {
  file: EbookFile;
  storyTitle?: string;
  part?: AudioPart;
}

export async function checkRecording(abs: AbsClient, settings: Readonly<Record<string, string>>, original: Manifest,
  { file, storyTitle, part }: Candidate, signal?: AbortSignal): Promise<SpeechMatch | undefined> {
  const manifest = part ? { ...original, session: sliceRecording(original.session, part) } : original;
  if (file.format !== 'epub' || !manifest.session.tracks.length) return;
  let found: SpeechMatch | undefined;
  if (storyTitle) {
    found = await verifyStory(abs, settings, manifest, file, storyTitle, signal);
    if (!found) {
      const paragraphs = partParagraphs(file.chapters, storyTitle);
      if (!paragraphs) return;
      const section = await packageStory(file, storyTitle, paragraphs);
      if (!section) return;
      file = section;
    }
  }
  if (!found) {
    let anchors = await verifyAlignment(abs, settings, manifest, file, signal);
    if (!anchors.length) anchors = await verifyFlexibleAlignment(abs, settings, manifest, file, signal);
    if (anchors.length < 3) return;
    found = { file, anchors };
  }
  if (part) {
    // Keep chapter offsets local to the individual ebook and audio times
    // absolute, including for two books inside a single physical track.
    const lastWord = found.file.chapters.reduce((count,c) =>
      count + c.paragraphs.reduce((a,p) => a + (p.match(/\S+/gu)?.length ?? 0),0),0) - 1;
    const points = withAudioEndpoints(found.anchors, manifest.session.duration, lastWord);
    const anchors = points.map(p => ({ ...p, time: p.time + part.start, segment: p.segment ?? 1 }));
    if (anchors.some(a => a.time < part.start || a.time > part.end || a.word < 0 || a.word > lastWord)) return;
    return { file: found.file, anchors };
  }
  return found;
}

function hasHeading(chapters: EbookChapter[], title: string) {
  const key = normalizeKey(title);
  return key.length >= 3 && (chapters.some(c =>
    [c.epub?.label, c.title].some(label => label && normalizeKey(label) === key)) ||
    Boolean(partParagraphs(chapters, title)));
}

// Only search books already available to this listener. Never scan other
// accounts' private downloads or trust filenames as evidence of contents.
export function* localCompanions(db: DatabaseSync, user: string, book: CatalogBook, story: string | undefined) {
  const match = ebookMatch(book, book.defaultEdition);
  const title = story ?? book.title;
  const seen = new Set<string>();
  const rows = db.prepare("SELECT revision,book_json FROM ebook_imports WHERE user_id=? AND status='ready' ORDER BY updated_at DESC").all(user);
  const chapters = db.prepare("SELECT chapters_json FROM ebook_assets WHERE revision=? AND format='epub'");
  for (const r of rows) {
    if (typeof r.revision !== 'string' || seen.has(r.revision)) continue;
    const other = JSON.parse(String(r.book_json)) as CatalogBook;
    if (!other.authors.some(match.matchesAuthor)) continue;
    seen.add(r.revision);
    const row = chapters.get(r.revision);
    if (!row) continue;
    const exact = !story && match.matchesTitle(other.title);
    if (!exact && !hasHeading(JSON.parse(String(row.chapters_json)), title)) continue;
    const asset = db.prepare('SELECT bytes FROM ebook_assets WHERE revision=?').get(r.revision);
    if (!(asset?.bytes instanceof Uint8Array) || hash('sha256', asset.bytes) !== r.revision) continue;
    yield { bytes: Buffer.from(asset.bytes), storyTitle: exact ? undefined : title };
  }
}

type Proof = NonNullable<Parameters<EbookIndexers['find']>[2]>;
type Lookup = (book: CatalogBook, edition: Edition, proof: Proof) => Promise<{ file: EbookFile; source: string } | undefined>;
export interface RecordingSearch {
  db: DatabaseSync;
  user: string;
  original: CatalogBook;
  query: CatalogBook;
  manifest: Manifest;
  lookup: Lookup;
  verify: (candidate: Candidate) => Promise<SpeechMatch | undefined>;
  signal?: AbortSignal;
  requireSpeech?: boolean;
  report?: (name: string, value: string) => void;
}

function validVolumeMap(points: PassageAnchor[], part: AudioPart) {
  return points.length >= 3 && points.every((p, i) => p.segment && p.time >= part.start && p.time <= part.end &&
    (points[i-1]?.segment === p.segment || passageRange(points, p.time, 'time')));
}

// An incomplete set remains readable during a retry. Match every published
// volume to this recording and its original range before filling any holes.
export function publishedVolumes(db: DatabaseSync, user: string, parent: string, manifest: Manifest) {
  const parts = audioParts(manifest.session, manifest.trackPaths);
  const audio = recordingRevision(manifest.session, manifest.trackSizes);
  const rows = db.prepare(`SELECT v.*, i.revision, i.attached_item_id, i.status, m.anchors_json
    FROM ebook_volumes v JOIN ebook_imports i USING(user_id, book_id)
    LEFT JOIN passage_maps m ON m.item_id = i.attached_item_id AND m.ebook_revision = i.revision AND m.audio_revision = ?
    WHERE v.user_id = ? AND v.parent_id = ? ORDER BY ordinal`).all(audio, user, parent);
  return rows.map(row => {
    const ordinal = Number(row.ordinal);
    const part = parts[ordinal - 1];
    const anchors: PassageAnchor[] = JSON.parse(String(row.anchors_json ?? '[]'));
    if (!part || row.total !== parts.length || row.start_seconds !== part.start || row.end_seconds !== part.end ||
        row.status !== 'ready' || row.attached_item_id !== manifest.id || !validVolumeMap(anchors, part))
      throw new Error('Existing volume no longer matches recording');
    return { ...part, ordinal, id: String(row.book_id), revision: String(row.revision), anchors: anchors.length };
  });
}

export async function findRecordingCompanions(options: RecordingSearch): Promise<Companion[]> {
  const { db, user, original, query, manifest, verify, lookup, report, signal } = options;
  const parts = audioParts(manifest.session, manifest.trackPaths);
  const seriesName = query.series?.[0]?.title ?? query.title;
  // Search small sets by their individual titles. For a long run of
  // separately authored reference books, share one series request per stage.
  const referenceSet = / Introductions$/i.test(query.title) && parts.length === manifest.session.tracks.length &&
    parts.every((part, i) => manifest.session.tracks[i].startOffset === part.start);
  const seriesSearch = parts.length > 12 && referenceSet && seriesName.length >= 5 ? {
    query: seriesName.replace(/introductions$/i, 'Introduction').slice(0, 200), listings: new Map(),
  } : undefined;
  const alternative = parts.length ? undefined : speechEbookQuery(original, manifest);
  const selected = alternative?.book ?? query;
  const adaptation = isAudioAdaptation(original, manifest);
  const found: Companion[] = [];
  const existing = parts.length ? publishedVolumes(db, user, original.id, manifest) : [];
  const used = new Set(existing.map(v => v.revision));
  const completed = new Set(existing.map(v => v.ordinal));
  let error: unknown;
  async function search(input: CatalogBook, part?: AudioPart): Promise<Companion | undefined> {
    signal?.throwIfAborted();
    const normalized = normalizeEbookBook(input);
    const storyTitle = alternative?.storyTitle;
    const evidence = new Map<string, SpeechMatch | undefined>();
    const attempts = new Map<string, Promise<SpeechMatch | undefined>>();
    const confirm = async (file: EbookFile, title?: string) => {
      const key = JSON.stringify([file.revision, title]);
      let work = attempts.get(key);
      if (!work) {
        work = verify({ file, storyTitle: title, part });
        attempts.set(key, work);
      }
      const result = await work;
      if (result && result.anchors.length >= 3) {
        evidence.set(file.revision, result);
        evidence.set(result.file.revision, result);
        return result;
      }
    };
    for (const local of localCompanions(db, user, normalized, storyTitle)) {
      signal?.throwIfAborted();
      const file = await validateEbook(local.bytes).catch(() => undefined);
      if (!file) continue;
      const reused = await confirm(file, local.storyTitle);
      if (reused) return { ...reused, source: local.storyTitle ? 'Library collection' : 'Library ebook' };
    }
    const requireSpeech = !!(options.requireSpeech || part || alternative);
    const proof: Proof = {
      key: JSON.stringify([user, manifest.id, original.id, part?.number, requireSpeech]),
      requireSpeech, seriesSearch, volume: !!part,
      verify: async file => Boolean(await confirm(file, storyTitle)),
      extractStory: async (file, title) => (await confirm(file, storyTitle ?? title))?.file,
    };
    const edition = input.defaultEdition;
    const release = await lookup(input, adaptation ? { ...edition, isGraphicAudio: true } : edition, proof);
    if (!release) return;
    const checked = evidence.get(release.file.revision);
    if (checked) return { ...release, ...checked };
    if (requireSpeech) {
      const result = await confirm(release.file, storyTitle);
      if (result) return { ...release, ...result };
      return;
    }
    return release;
  }
  if (!parts.length) {
    const result = await search(selected);
    return result ? [result] : [];
  }
  let cursor = 0;
  async function next() {
    while (cursor < parts.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      if (completed.has(index + 1)) continue;
      const part = parts[index];
      const artist = manifest.session.tracks.length === parts.length && manifest.session.tracks[index].startOffset === part.start
        ? manifest.trackArtists?.[index] : undefined;
      const volume = referenceVolume(query, { ...part, artist }, process.env.EBOOK_ANNA_INDEX);
      if (!volume) continue;
      report?.('volume', volume.title);
      const result = await search(volume, part).catch(reason => { error = reason; return undefined; });
      if (!result?.anchors?.length || used.has(result.file.revision)) continue;
      used.add(result.file.revision);
      found.push({ ...result, part, authors: volume.authors, ordinal: index + 1, total: parts.length });
    }
  }
  // Overlap client polling, while the listener's speech queue remains bounded.
  await Promise.all(Array.from({ length: Math.min(3, parts.length) }, next));
  found.sort((a, b) => a.part!.start - b.part!.start);
  if (!found.length && error) throw error;
  return found;
}

// Called inside the same transaction as the parent publication. Each volume
// has its own reader asset, checkpoint identity and recording-specific map.
export function saveVolumes(db: DatabaseSync, user: string, parent: CatalogBook, manifest: Manifest, results: Companion[]) {
  if (!manifest.id || manifest.session.libraryItemId !== manifest.id) throw new Error('Missing recording identity');
  const revision = recordingRevision(manifest.session, manifest.trackSizes);
  const ids: string[] = [];
  const existing = publishedVolumes(db, user, parent.id, manifest);
  const seen = new Set(existing.map(v => v.revision));
  const parts = audioParts(manifest.session, manifest.trackPaths);
  for (const { file, source, anchors, part, total, ordinal, authors } of results) {
    const expected = ordinal && parts[ordinal - 1];
    if (!part || !expected || parts.length !== total || expected.number !== part.number ||
        expected.start !== part.start || expected.end !== part.end || !anchors ||
        !validVolumeMap(anchors, part) || seen.has(file.revision))
      throw new Error('Invalid volume alignment');
    seen.add(file.revision);
    const id = existing.length || ids.length ? volumeId(parent.id, part.number) : parent.id;
    const edition = { ...parent.defaultEdition, libraryItemId: manifest.id };
    const book = { ...parent, id, authors: authors ?? parent.authors, title: part.title, subtitle: parent.title, defaultEdition: edition };
    db.prepare('INSERT OR IGNORE INTO ebook_assets (revision,format,bytes,chapters_json) VALUES(?,?,?,?)')
      .run(file.revision, file.format, file.bytes, JSON.stringify(file.chapters));
    const inserted = db.prepare("INSERT INTO ebook_imports (user_id,book_id,book_json,edition_json,status,source,revision,attached_item_id,updated_at) " +
      "VALUES(?,?,?,?,'ready',?,?,?,?) ON CONFLICT(user_id,book_id) DO UPDATE SET status='ready',book_json=excluded.book_json," +
      "edition_json=excluded.edition_json,source=excluded.source,revision=excluded.revision,attached_item_id=excluded.attached_item_id," +
      "updated_at=excluded.updated_at WHERE ebook_imports.status IN ('searching','failed','unavailable','needs-review') " +
      "AND ebook_imports.book_id=? AND (ebook_imports.attached_item_id=? OR ebook_imports.attached_item_id IS NULL)")
      .run(user, id, JSON.stringify(book), JSON.stringify(edition), source, file.revision, manifest.id, Date.now(), parent.id, manifest.id);
    if (!inserted.changes) throw new Error('Volume already exists');
    db.prepare('INSERT INTO ebook_volumes (user_id,book_id,parent_id,ordinal,total,start_seconds,end_seconds) VALUES(?,?,?,?,?,?,?)')
      .run(user, id, parent.id, ordinal ?? ids.length + 1, total, part.start, part.end);
    db.prepare('INSERT OR IGNORE INTO passage_maps (item_id, ebook_revision, audio_revision, anchors_json) VALUES(?,?,?,?)')
      .run(manifest.id, file.revision, revision, JSON.stringify(anchors));
    const stored = db.prepare('SELECT anchors_json FROM passage_maps WHERE item_id=? AND ebook_revision=? AND audio_revision=?')
      .get(manifest.id, file.revision, revision);
    if (!validVolumeMap(JSON.parse(String(stored?.anchors_json ?? '[]')), part))
      throw new Error('Conflicting volume map');
    ids.push(id);
  }
  return ids;
}
