import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GrabJob, PlaybackSession } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { ManualBook, ManualRelease, SpokarrClient, SpokarrRequest } from '../clients/spokarr.js';
import type { DiscoveryCandidate } from './discovery-grouping.js';

export type ExternalRecordingSource = Extract<NonNullable<GrabJob['source']>, { provider: 'audiobookdb' }>;

type Recording = { book: ManualBook; minutes: number; abridgmentKnown: boolean };
type StoredGrab = { recording: string; release_fingerprint: string | null; request_id: string | null; remote_id: string | null };

const supportedLanguages = ['english', 'german', 'french', 'italian', 'spanish', 'japanese', 'dutch'];
// Spokarr's manual API represents one complete release.
const partialRelease = /\b(?:part|pt|disc|cd|volume|vol|book)s?\s*\d+\s*(?:of|to|through|and|\d)\s*\d*|\b(?:part|pt|disc|cd)\s*(?:\d+|[ivxlcdm]+)\b|\b(?:sampler|excerpt|preview|omnibus|anthology|collection|box set|boxed set)\b/i;

function words(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function manualGrabId(source: ExternalRecordingSource): string {
  return `grab-audiobookdb-${source.workId.length}-${source.workId}-${source.recordingId}`;
}

// Spokarr deduplicates by these fields, without considering runtime, year,
// language, or the catalog recording ID. Reserve that slot before any POST.
function requestKey(book: ManualBook): string {
  const spellOutUmlauts = (value: string) => value.toLowerCase()
    .replaceAll('ä', 'ae').replaceAll('ö', 'oe').replaceAll('ü', 'ue').replaceAll('ß', 'ss');
  return JSON.stringify([
    ...[book.title, book.author, book.narrator].map((value) =>
      words(spellOutUmlauts(value)).replace(/[^a-z0-9 ]/g, ' ').replace(/ +/g, ' ').trim()),
    book.abridged, book.kind === 'drama',
  ]);
}

function fingerprint(release: { title: string; size?: number; protocol?: string }): string {
  return createHash('sha256').update(JSON.stringify([release.title, release.size ?? 0, release.protocol ?? 'usenet'])).digest('hex');
}

function catalogRecording(candidate: DiscoveryCandidate): Recording | null {
  const { book } = candidate;
  const edition = book.defaultEdition;
  const language = candidate.language?.trim().toLowerCase() ?? '';
  const title = clean(edition.title);
  const author = clean(book.authors[0] ?? '');
  const narrator = clean(edition.narrators[0] ?? '');
  // Spokarr can express one author and one exact narrator in a manual request.
  if (!title || title.length > 200 || partialRelease.test(words(title)) ||
      book.authors.length !== 1 || !author || author.length > 120 ||
      edition.narrators.length !== 1 || !narrator || narrator.length > 120 ||
      !supportedLanguages.includes(language) || edition.asins.length || edition.partCount !== 1 ||
      !edition.minutes || !Number.isFinite(edition.minutes)) return null;
  return {
    book: { title, author, narrator, requireNarrator: true, language,
      year: /^\d{4}(?=-|$)/.exec(edition.releaseDate ?? '')?.[0] ?? '',
      kind: edition.isGraphicAudio ? 'drama' : 'audiobook',
      abridged: edition.abridgmentKnown === true && !edition.isUnabridged },
    minutes: edition.minutes,
    abridgmentKnown: edition.abridgmentKnown === true,
  };
}

function matchesRelease(release: ManualRelease, recording: Recording): boolean {
  if (release?.ok !== true || typeof release.guid !== 'string' || !release.guid ||
      typeof release.title !== 'string' || !Array.isArray(release.plus) ||
      !Array.isArray(release.minus) || release.minus.length) return false;
  const { book } = recording;
  const filename = words(release.title);
  const title = words(book.title);
  const author = words(book.author);
  const narrator = words(book.narrator);
  // Spokarr's score allows partial titles and a single matching name token.
  // Match whole credited fields to distinguish names such as "Reader" and "Reader Jr".
  const fields = release.title.split(/\s+[-–—|]\s+|[()[\]]/).map(words)
    .map((field) => field.replace(/\s+(?:m4b|mp3|aac|flac|opus)$/, '')).filter(Boolean);
  const authorCredit = [author, `by ${author}`];
  const readerMarker = /(?:^| )(?:(?:narrated|read) by|gelesen von|gesprochen von|lu par|letto da|narrado por) /;
  const separateTitleAndAuthor = fields.includes(title) && fields.some((field) => authorCredit.includes(field));
  const combinedTitleAndAuthor = fields.some((field) => {
    const credit = field.split(readerMarker)[0].trim();
    return credit === `${title} by ${author}` || credit === `${title} ${author}` ||
      credit === `${author} ${title}`;
  });
  const narratorCredit = fields.some((field) => field.split(readerMarker).at(-1) === narrator);
  if (!(separateTitleAndAuthor || combinedTitleAndAuthor) || !narratorCredit ||
      !release.plus.includes('narrator')) return false;
  const rest = filename.replace(title, '');
  const years = rest.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  if (partialRelease.test(rest) ||
      (book.year && years.some((year) => year !== book.year)) ||
      /\b(?:graphic ?audio|full cast)\b/.test(rest) !== (book.kind === 'drama') ||
      (book.kind === 'drama' && !/\bgraphic ?audio\b/.test(rest))) return false;
  if (book.abridged) return /\b(?:abridged|gekuerzt|gekurzt)\b/.test(rest);
  if (/\b(?:abridged|gekuerzt|gekurzt)\b/.test(rest)) return false;
  return recording.abridgmentKnown || release.plus.includes('unabridged');
}

function requestKeyMatches(request: SpokarrRequest, book: ManualBook): boolean {
  const remote = request.book;
  return remote?.manual === true &&
    words(remote.title) === words(book.title) &&
    remote.authors?.length === 1 && words(remote.authors[0]) === words(book.author) &&
    remote.narrators?.length === 1 && words(remote.narrators[0]) === words(book.narrator) &&
    remote.abridged === book.abridged && Boolean(remote.drama) === (book.kind === 'drama');
}

function requestMatches(request: SpokarrRequest, book: ManualBook): boolean {
  return requestKeyMatches(request, book) && Boolean(request.id) && /^M[A-Z0-9]{9}$/.test(request.asin) &&
    request.book?.language === book.language && (request.book?.release ?? '').slice(0, 4) === book.year;
}

function matchesPlayback(playback: PlaybackSession, recording: Recording): boolean {
  const { book, minutes } = recording;
  const estimatedDuration = minutes * 60;
  const durationTolerance = Math.min(60, estimatedDuration * 0.1);
  if (words(playback.title) !== words(book.title) ||
      playback.authors?.length !== 1 || words(playback.authors[0]) !== words(book.author) ||
      words(playback.narratorName ?? '') !== words(book.narrator) ||
      !Number.isFinite(playback.duration) || Math.abs(playback.duration - estimatedDuration) > durationTolerance ||
      !playback.tracks.length) return false;
  const files = new Set<string>();
  let offset = 0;
  for (const [index, track] of playback.tracks.entries()) {
    if (!track.ino || files.has(track.ino) || !Number.isInteger(track.index) || !Number.isFinite(track.startOffset) || Math.abs(track.startOffset - offset) > 0.1 ||
        !Number.isFinite(track.duration) || track.duration <= 0 ||
        (index > 0 && track.index <= playback.tracks[index - 1].index)) return false;
    files.add(track.ino);
    offset += track.duration;
  }
  if (Math.abs(playback.duration - offset) > 0.1) return false;
  let chapterEnd = 0;
  for (const chapter of playback.chapters) {
    if (!Number.isFinite(chapter.start) || !Number.isFinite(chapter.end) ||
        chapter.start < chapterEnd - 0.1 || chapter.end <= chapter.start ||
        chapter.end > playback.duration + 0.1) return false;
    chapterEnd = chapter.end;
  }
  return true;
}

export class SpokarrManualGrab {
  constructor(
    private readonly spokarr: SpokarrClient,
    private readonly abs: AbsClient,
    private readonly db: DatabaseSync,
    private readonly settings: () => Readonly<Record<string, string>>,
  ) {}

  scope(): string {
    const { absUrl, absLibraryId, spokarrUrl } = this.settings();
    return JSON.stringify([absUrl, absLibraryId, spokarrUrl]);
  }

  private stored(id: string, scope: string): StoredGrab | undefined {
    return this.db.prepare('SELECT * FROM spokarr_manual_grabs WHERE job_id = ? AND scope = ?')
      .get(id, scope) as StoredGrab | undefined;
  }

  prepare(id: string, scope: string, candidate: DiscoveryCandidate): boolean {
    const recording = catalogRecording(candidate);
    if (!recording) return false;
    const json = JSON.stringify(recording);
    this.db.prepare(`INSERT OR IGNORE INTO spokarr_manual_grabs (job_id, scope, recording, request_key)
      VALUES (?, ?, ?, ?)`).run(id, scope, json, requestKey(recording.book));
    return this.stored(id, scope)?.recording === json;
  }

  canResume(id: string, scope: string): boolean {
    return Boolean(this.stored(id, scope));
  }

  async verify(id: string, scope: string, itemId: string, token: string): Promise<boolean> {
    const row = this.stored(id, scope);
    if (!row) return false;
    const recording = JSON.parse(row.recording) as Recording;
    const item = await this.abs.getAudioManifest(token, itemId).catch(() => null);
    return Boolean(item && item.id === itemId && item.libraryId === this.settings().absLibraryId &&
      matchesPlayback(item.session, recording));
  }

  async run(
    id: string,
    scope: string,
    getListenerTokens: () => ReadonlySet<string>,
    update: (patch: Partial<GrabJob>) => void,
    isClosed: () => boolean,
    pollIntervalMs: number,
    explicitRetry: boolean,
  ): Promise<void> {
    const row = this.stored(id, scope);
    if (!row) throw new Error('Missing verified recording');
    const recording = JSON.parse(row.recording) as Recording;
    const { book } = recording;
    const api = this.spokarr.manualRequests();
    let remoteId = row.remote_id;
    let requestId = row.request_id;
    let selectedFingerprint = row.release_fingerprint;
    const find = async () => {
      const possible = (await api.list()).filter((request) => requestKeyMatches(request, book));
      if (!possible.length) return null;
      if (!selectedFingerprint || possible.length !== 1 || !requestMatches(possible[0], book) ||
          (requestId && (possible[0].id !== requestId || possible[0].asin !== remoteId))) {
        throw new Error('Spokarr could not verify request identity');
      }
      return possible[0];
    };
    const remember = (request: SpokarrRequest) => {
      if (!requestMatches(request, book) || (requestId && (request.id !== requestId || request.asin !== remoteId))) {
        throw new Error('Spokarr returned a different request');
      }
      requestId = request.id;
      remoteId = request.asin;
      this.db.prepare('UPDATE spokarr_manual_grabs SET request_id = ?, remote_id = ? WHERE job_id = ? AND scope = ?')
        .run(requestId, remoteId, id, scope);
    };
    const failed = (request: SpokarrRequest) => ['failed', 'not_found', 'declined'].includes(request.status);
    let request = await find();
    if (isClosed()) return;
    if (!request || (explicitRetry && failed(request))) {
      // Once an exact upstream request was linked, its disappearance does not
      // authorize another download. It may already have published a library item.
      if (!request && requestId) throw new Error('The submitted recording disappeared from Spokarr');
      const releases = await api.search(book);
      if (isClosed()) return;
      const selected = Array.isArray(releases) && releases.find((release) => matchesRelease(release, recording));
      if (!selected) throw new Error('No compatible release');
      selectedFingerprint = fingerprint(selected);
      this.db.prepare('UPDATE spokarr_manual_grabs SET release_fingerprint = ? WHERE job_id = ? AND scope = ?')
        .run(selectedFingerprint, id, scope);
      try {
        request = await api.submit(book, selected.guid);
      } catch (error) {
        if (isClosed()) return;
        // A lost response or conflict can mean Spokarr already accepted the POST.
        request = await find();
        if (!request) throw error;
      }
    }
    if (isClosed()) return;
    remember(request);

    while (!isClosed()) {
      if (request) {
        if (failed(request)) throw new Error('Spokarr acquisition failed');
        if (request.release && (!request.release.title || fingerprint(request.release) !== selectedFingerprint)) {
          throw new Error('Spokarr substituted a different release');
        }
        if (request.status === 'available' || request.status === 'processing') {
          if (request.status === 'available' && request.absId && request.release) {
            for (const token of [...getListenerTokens()]) {
              if (isClosed()) return;
              if (!await this.verify(id, scope, request.absId, token).catch(() => false)) continue;
              update({ status: 'ready', progress: 100, message: null, libraryItemId: request.absId });
              return;
            }
          }
          update({ status: 'processing', progress: 100, message: 'Waiting for the complete recording in Audiobookshelf…' });
        } else if (request.status === 'downloading') {
          const progress = Number.isFinite(request.progress) ? Math.max(0, Math.min(100, Math.round(request.progress))) : 0;
          update({ status: 'downloading', progress, message: 'Downloading the selected recording…' });
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs).unref());
      if (isClosed()) return;
      request = await find().catch(() => null);
    }
  }
}
