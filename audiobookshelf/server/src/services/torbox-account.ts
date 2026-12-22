import { AcquisitionError, RecordingMismatch } from '../lib/acquisition-error.js';
import { searchSelection, indexerPriorities } from '../db/indexer-priorities.js';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, Edition, GrabJob, QualityProfile } from '@audiostream/shared';
import { firstPassSeeders, PublicProwlarr, type PublicRelease } from '../clients/public-prowlarr.js';
import { TorboxClient, TorrentAlreadyQueued } from '../clients/torbox.js';
import { releaseLanguageAllowed, compareQuality, labeledReleaseQuality } from './quality-ranking.js';
import { audioExtension, type AudioExtension, type StagedAudioPublisher, type StagedRecording } from './staged-audio-publisher.js';

interface AccountFile {
  id: number;
  name: string;
  extension: AudioExtension;
  bytes: number;
}

interface AccountTorrent {
  id: number;
  name: string;
  files: AccountFile[];
}

interface AccountPlan {
  verified?: true;
  torrent: AccountTorrent;
  files: AccountFile[];
  metadata: StagedRecording['metadata'];
  minutes: number | null;
}

const partPattern = /\b(?:part|pt|disc|cd)\s*(\d+)(?:\s*of\s*(\d+))?\b/i;
const partial = /\b(?:sample|sampler|excerpt|preview|box set|boxed set|anthology|omnibus)\b/;

function object(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function number(input: unknown): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
}

function matchesHash(input: unknown, approvedHash: string): boolean {
  return typeof input === 'string' && input.toLowerCase() === approvedHash;
}

function identifiesTorrent(row: Record<string, unknown>, hash: string): boolean {
  return matchesHash(row.hash, hash) || (Array.isArray(row.alternative_hashes) &&
    row.alternative_hashes.some(value => matchesHash(value, hash)));
}

function torrent(input: unknown): AccountTorrent | null {
  const row = object(input);
  if (!row || !number(row.id) || typeof row.name !== 'string' || !row.name.trim() ||
      row.download_finished !== true || !Array.isArray(row.files) || row.files.length > 1000) return null;
  const files: AccountFile[] = [];
  for (const inputFile of row.files) {
    const file = object(inputFile);
    if (!file || typeof file.name !== 'string') return null;
    const extension = audioExtension(file.name);
    if (!extension) continue;
    if (!number(file.id) || !number(file.size) || !file.size || files.some((entry) => entry.id === file.id)) return null;
    files.push({ id: file.id, name: file.name, bytes: file.size, extension });
  }
  return files.length ? { id: row.id, name: row.name, files: files.sort((a, b) => a.id - b.id) } : null;
}

function words(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matches(name: string, book: Pick<CatalogBook, 'authors' | 'subtitle'>, edition: Edition): boolean {
  const stripped = name.replace(/\.(?:mp3|m4[ab]|flac)$/i, '');
  const fields = stripped.split(/\s+[-–—|]\s+|[()[\]]/).map(words).filter(Boolean);
  const title = words(edition.title);
  if (!title || !book.authors?.length || !edition.narrators?.length) return false;
  const authors = book.authors.map(words);
  const titleWithAuthor = `${title} by ${authors[0]}`;
  const fullTitle = book.subtitle ? words(edition.title + ' ' + book.subtitle) : title;
  const titleMatches = fields[0] === fullTitle || fields[0] === title || fields[0] === titleWithAuthor ||
    (fields[0] === authors[0] && fields[1] === title);
  const credits = fields.map((field) => field.replace(/^(?:by|read by|narrated by) /, ''));
  if (!titleMatches || authors.some((author, index) =>
    !author || (!credits.includes(author) && !(index === 0 && fields[0] === titleWithAuthor))) ||
    edition.narrators.some((narrator) => !words(narrator) || !credits.includes(words(narrator)))) return false;
  const rest = ` ${words(stripped)} `.replace(` ${title} `, ' ');
  const abridged = /\babridged\b/.test(rest);
  const graphic = /\bgraphic ?audio\b/.test(rest);
  return graphic === edition.isGraphicAudio && !partial.test(rest) &&
    !/\b(?:part|pt|disc|cd)\s*\d+\b/.test(rest) &&
    !(abridged && edition.isUnabridged) &&
    !(edition.abridgmentKnown && !edition.isUnabridged && !abridged);
}

function orderedFiles(entry: AccountTorrent, edition: Edition): AccountFile[] | null {
  const files = entry.files.map((file) => {
    const name = file.name.split('/').at(-1)!;
    return { file, number: partPattern.exec(name), name: words(name.slice(0, -file.extension.length)) };
  });
  if (files.some((entry) => partial.test(entry.name))) return null;
  const numberedTracks = edition.partCount === 1 && edition.minutes && files.length > 1 &&
    files.every(item => item.number && words(item.name.replace(partPattern, '')) === words(edition.title));
  const partCount = numberedTracks ? files.length : Math.max(1, edition.partCount);
  if (partCount > 1) {
    if (files.length !== partCount) return null;
    const ordered = files.sort((a, b) => Number(a.number?.[1]) - Number(b.number?.[1]));
    if (ordered.some((entry, index) => Number(entry.number?.[1]) !== index + 1 ||
        (entry.number?.[2] && Number(entry.number[2]) !== partCount))) return null;
    return ordered.map(({ file }) => file);
  }
  if (files.some((entry) => entry.number)) return null;
  if (files.length === 1) return [files[0].file];
  if (!edition.minutes) return null;
  const numbered = files.map((file) => ({
    ...file, index: Number(/^(?:(?:chapter|track) )?(\d+)\b/.exec(file.name)?.[1]),
  })).sort((a, b) => a.index - b.index);
  return numbered.every((file, index) => index + 1 === file.index) ? numbered.map(({ file }) => file) : null;
}

export function torboxGrabId(asins: string[], source?: GrabJob['source'], publicRelease = false): string {
  const key = asins.length ? asins.map((asin) => asin.toUpperCase()) : source;
  return (publicRelease ? 'grab-torbox-public-' : 'grab-torbox-') + createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

export class TorboxAccount {
  private readonly client = new TorboxClient();
  private readonly stop = new AbortController();
  private readonly preparing = new Map<string, Promise<boolean>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly publisher: StagedAudioPublisher,
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly qualityProfile?: (id: string) => QualityProfile,
  ) {}

  isConfigured(): boolean {
    return this.publisher.isConfigured() && Boolean(this.settings().torboxApiKey);
  }

  scope(): string {
    const { absUrl, absLibraryId } = this.settings();
    return JSON.stringify([absUrl, absLibraryId]);
  }

  private stored(id: string): AccountPlan | null {
    const row = this.db.prepare('SELECT plan FROM torbox_account_grabs WHERE job_id = ? AND scope = ?')
      .get(id, this.scope()) as { plan: string } | undefined;
    return row ? JSON.parse(row.plan) as AccountPlan : null;
  }

  prepare(id: string, book: CatalogBook, edition: Edition): Promise<boolean> {
    if (!this.isConfigured() || typeof edition?.title !== 'string' ||
        !Array.isArray(book.authors) || !book.authors.every((author) => typeof author === 'string') ||
        !Array.isArray(edition.narrators) || !edition.narrators.every((narrator) => typeof narrator === 'string') ||
        !Number.isInteger(edition.partCount) || edition.partCount < 1 ||
        (edition.minutes !== null && (!Number.isFinite(edition.minutes) || edition.minutes <= 0))) return Promise.resolve(false);
    const stored = this.stored(id);
    if (stored) {
      const sameRecording = matches(stored.torrent.name, book, edition) &&
        JSON.stringify(orderedFiles(stored.torrent, edition)) === JSON.stringify(stored.files) &&
        stored.minutes === edition.minutes && stored.metadata.asin === (edition.asins.length === 1 ? edition.asins[0] : undefined);
      if (!sameRecording) return Promise.resolve(false);
      if (!stored.verified) {
        this.db.prepare('UPDATE torbox_account_grabs SET plan = ? WHERE job_id = ? AND scope = ?')
          .run(JSON.stringify({ ...stored, verified: true }), id, this.scope());
      }
      return Promise.resolve(true);
    }
    const key = this.scope() + id;
    const existing = this.preparing.get(key);
    if (existing) return existing;
    const operation = this.find(id, book, edition).catch(() => false).finally(() => this.preparing.delete(key));
    this.preparing.set(key, operation);
    return operation;
  }

  private async find(id: string, book: CatalogBook, edition: Edition): Promise<boolean> {
    const token = this.settings().torboxApiKey;
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(15_000)]);
    const inventory = await this.client.list(token, signal);
    const profile = this.qualityProfile?.(id);
    const matching: { entry: AccountTorrent; files: AccountFile[] }[] = [];
    for (const raw of inventory) {
      const summary = object(raw);
      if (!summary || !number(summary.id) || summary.download_finished !== true ||
          typeof summary.name !== 'string' || !matches(summary.name, book, edition) ||
          !releaseLanguageAllowed(profile, summary.name, edition.title, edition.language)) continue;
      const entry = torrent(await this.client.byId(token, summary.id, signal));
      if (!entry || entry.id !== summary.id || entry.name !== summary.name) continue;
      const files = orderedFiles(entry, edition);
      if (files) matching.push({ entry, files });
    }
    const quality = ({ entry, files }: typeof matching[number]) => ({
      ...labeledReleaseQuality(entry.name),
      audioFormat: files.every((file) => file.extension === '.m4b') ? 'm4b' : null,
    });
    if (profile) matching.sort((a, b) => compareQuality(quality(a), quality(b), profile));
    const [best, next] = matching;
    if (!best || (next && (!profile || compareQuality(quality(best), quality(next), profile) === 0))) return false;
    const { entry, files } = best;
    const plan: AccountPlan = {
      verified: true, torrent: entry, files,
      metadata: { title: edition.title, authors: book.authors, narrators: edition.narrators,
        publisher: edition.publisher, asin: edition.asins.length === 1 ? edition.asins[0] : undefined },
      minutes: edition.minutes,
    };
    this.db.prepare('INSERT OR IGNORE INTO torbox_account_grabs (job_id, scope, plan) VALUES (?, ?, ?)')
      .run(id, this.scope(), JSON.stringify(plan));
    return true;
  }

  releaseQuality(id: string) {
    const plan = this.stored(id);
    if (!plan) return null;
    const formats = new Set(plan.files.map((file) => file.extension));
    return {
      ...labeledReleaseQuality(plan.torrent.name),
      audioFormat: formats.size === 1 ? plan.files[0].extension : null,
    };
  }

  canResume(id: string): boolean {
    return this.isConfigured() && this.stored(id)?.verified === true;
  }

  private publicationKey(id: string): string {
    return 'audiostream-' + createHash('sha256').update(this.scope() + id).digest('hex');
  }

  acquire(id: string, update: (patch: Partial<GrabJob>) => void): Promise<string> {
    const token = this.settings().torboxApiKey;
    return this.publisher.acquire(this.publicationKey(id), async () => {
      const plan = this.stored(id);
      if (!plan?.verified) throw new Error('No confirmed account recording.');
      const fresh = torrent(await this.client.byId(token, plan.torrent.id, this.stop.signal));
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(plan.torrent)) {
        throw new Error('The confirmed TorBox file manifest has changed.');
      }
      return {
        ...plan,
        files: plan.files.map(({ id, bytes, extension }) => ({
          bytes, extension, open: (signal) => this.client.open(token, fresh.id, id, signal),
        })),
      };
    }, update);
  }

  verifyForListener(id: string, itemId: string, token: string): Promise<boolean> {
    return this.canResume(id) ? this.publisher.verifyForListener(this.publicationKey(id), itemId, token) : Promise.resolve(false);
  }

  async close(): Promise<void> {
    this.stop.abort();
    await Promise.allSettled(this.preparing.values());
    await this.publisher.close();
  }
}

interface PublicPlan {
  release: PublicRelease;
  metadata: StagedRecording['metadata'];
  edition: Edition;
  torrentId?: number;
  queued?: boolean;
  verifyNarrators?: boolean;
  subtitle?: string | null;
  rejectedHashes?: string[];
}

export type PublicTorboxLookup = 'matched' | 'missing' | 'unavailable';

export class TorboxPublic {
  private readonly client = new TorboxClient();
  private readonly stop = new AbortController();
  private readonly preparing = new Map<string, Promise<PublicTorboxLookup>>();

  private readonly submissions = new Map<string, Promise<number | null>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly publisher: StagedAudioPublisher,
    private readonly settings: () => Readonly<Record<string, string>>,
    private readonly pollIntervalMs = 2500,
    private readonly qualityProfile?: (id: string) => QualityProfile,
  ) {}

  isConfigured(): boolean {
    return this.publisher.isConfigured() && Boolean(this.settings().torboxApiKey) &&
      PublicProwlarr.isConfigured(this.settings());
  }

  scope(): string {
    const { absUrl, absLibraryId, torboxApiKey, publicProwlarrUrl, publicProwlarrApiKey, publicProwlarrIndexerIds } = this.settings();
    return createHash('sha256').update(JSON.stringify([
      absUrl, absLibraryId, torboxApiKey, publicProwlarrUrl, publicProwlarrApiKey, publicProwlarrIndexerIds,
    ])).digest('hex');
  }

  private stored(id: string): PublicPlan | null {
    const row = this.db.prepare('SELECT plan FROM torbox_public_grabs WHERE job_id = ? AND scope = ?')
      .get(id, this.scope()) as { plan: string } | undefined;
    return row ? JSON.parse(row.plan) as PublicPlan : null;
  }

  prepare(id: string, book: CatalogBook, edition: Edition): Promise<PublicTorboxLookup> {
    if (!this.isConfigured()) return Promise.resolve('unavailable');
    if (!edition.minutes || !book.authors.length) return Promise.resolve('missing');
    if (this.stored(id)) return Promise.resolve('matched');
    const scope = this.scope();
    const key = scope + id;
    const existing = this.preparing.get(key);
    if (existing) return existing;
    const operation = this.find(id, scope, book, edition).catch((): PublicTorboxLookup => 'unavailable').finally(() => this.preparing.delete(key));
    this.preparing.set(key, operation);
    return operation;
  }

  private async find(id: string, scope: string, book: Pick<CatalogBook, 'authors' | 'subtitle'> & Partial<Pick<CatalogBook, 'editions'>>, edition: Edition, previous?: PublicPlan): Promise<PublicTorboxLookup> {
    const query = [edition.title, ...book.authors].join(' ').trim();
    if (!query || query.length > 512) return 'unavailable';
    const permitted = searchSelection(this.db,'public');
    if (!permitted(0)) return 'missing';
    const result = await new PublicProwlarr(this.settings(), this.stop.signal).search(query, permitted);
    const profile = this.qualityProfile?.(id);
    const rejectedHashes = previous ? [...(previous.rejectedHashes ?? []), previous.release.hash] : [];
    const releases = result.releases.filter(row => !rejectedHashes.includes(row.hash));
    const credited = releases.filter(row => matches(row.title, book, edition) && releaseLanguageAllowed(profile,row.title,edition.title,edition.language));
    // A title-and-author-only listing can be verified from the audio before publication.
    const provisional = releases.filter(row => {
      const fields = row.title.split(/\s+[-–—|]\s+/).map(words);
      const titles = [words(edition.title)];
      if (book.subtitle) titles.push(words(edition.title + ' ' + book.subtitle));
      const authors = book.authors.map(words).join(' ');
      const year = edition.releaseDate?.match(/^\d{4}/)?.[0];
      const readerField = row.title.split(/\s+[-–—|]\s+/)[2]?.replace(/^(?:(?:narrated|read) by)\s+/i, '').trim();
      const extraCredit = fields.length === 3 && readerField && /^(?:\p{Lu}[\p{L}’'.-]*\s+){1,4}\p{Lu}[\p{L}’'.-]*$/u.test(readerField) &&
        !/\b(?:abridged|part|book|volume|disc|drama|cast|audio|edition)\b/i.test(readerField);
      return (fields.length === 2 || extraCredit) && titles.includes(fields[0]) && !!authors &&
        (fields[1] === authors || (year && fields[1] === authors + ' ' + year)) &&
        !partial.test(fields.slice(2).join(' ')) && !edition.isGraphicAudio &&
        releaseLanguageAllowed(profile, row.title, edition.title, edition.language);
    });
    const otherEditions = new Map<PublicRelease, Edition>();
    for (const row of releases) {
      if (credited.includes(row)) continue;
      const other = book.editions?.find(item => words(item.title) === words(edition.title) && item.minutes &&
        item.language === edition.language && item.isGraphicAudio === edition.isGraphicAudio &&
        item.isUnabridged === edition.isUnabridged && matches(row.title, book, item) &&
        releaseLanguageAllowed(profile, row.title, item.title, item.language));
      if (other) otherEditions.set(row, other);
    }
    const matching = [...credited, ...otherEditions.keys(), ...provisional.filter(row => !otherEditions.has(row))];
    const priorities = indexerPriorities(this.db, 'public');
    const compare = (a: PublicRelease, b: PublicRelease) =>
      Number((b.seeders ?? 0) >= firstPassSeeders) - Number((a.seeders ?? 0) >= firstPassSeeders) ||
      Number(credited.includes(b)) - Number(credited.includes(a)) ||
      Number(otherEditions.has(b)) - Number(otherEditions.has(a)) || (profile
      ? compareQuality(labeledReleaseQuality(a.title), labeledReleaseQuality(b.title), profile) : 0) || priorities(a.indexerId) - priorities(b.indexerId) || (b.seeders ?? 0) - (a.seeders ?? 0);
    const [release] = matching.sort(compare);
    const runnerUp = matching.find(row => row.hash !== release.hash &&
      !(row.indexerId === release.indexerId && credited.includes(row) && credited.includes(release) &&
        words(row.title) === words(release.title)));
    if (scope !== this.scope() || (runnerUp && compare(release, runnerUp) === 0)) return 'unavailable';
    if (!release) return result.hasRejectedRows ? 'unavailable' : 'missing';
    edition = otherEditions.get(release) ?? edition;
    const plan: PublicPlan = {
      release, edition, rejectedHashes, subtitle: book.subtitle, verifyNarrators: !credited.includes(release) && !otherEditions.has(release),
      metadata: { title: edition.title, authors: book.authors, narrators: edition.narrators,
        publisher: edition.publisher, asin: edition.asins.length === 1 ? edition.asins[0] : undefined },
    };
    if (previous) {
      const replaced = this.db.prepare(`UPDATE torbox_public_grabs SET plan = ? WHERE job_id = ? AND scope = ?
        AND json_extract(plan, '$.release.hash') = ?`).run(JSON.stringify(plan), id, scope, previous.release.hash);
      return replaced.changes ? 'matched' : 'unavailable';
    }
    this.db.prepare('INSERT OR IGNORE INTO torbox_public_grabs (job_id, scope, plan) VALUES (?, ?, ?)')
      .run(id, scope, JSON.stringify(plan));
    return 'matched';
  }

  releaseQuality(id: string) {
    const plan = this.stored(id);
    return plan ? labeledReleaseQuality(plan.release.title) : null;
  }

  waitingForFallbackSlot(id: string): boolean {
    const plan = this.stored(id);
    return plan?.queued === true && plan.torrentId === undefined && (plan.release.seeders ?? 0) < firstPassSeeders;
  }

  firstPassEligible(id: string): boolean {
    return (this.stored(id)?.release.seeders ?? 0) >= firstPassSeeders;
  }

  recheckPublicRelease(id: string): Promise<void> {
    const indexerId = this.stored(id)?.release.indexerId;
    if (indexerId === undefined) return Promise.reject(new Error('No approved public torrent.'));
    return new PublicProwlarr(this.settings(), this.stop.signal).verifyIndexers(indexerId);
  }

  canResume(id: string): boolean {
    return this.isConfigured() && Boolean(this.stored(id));
  }

  private publicationKey(id: string): string {
    const { absUrl, absLibraryId } = this.settings();
    return 'audiostream-' + createHash('sha256').update(JSON.stringify([absUrl, absLibraryId, id])).digest('hex');
  }

  private ensureTorrent(scope: string, token: string, hash: string, signal: AbortSignal): Promise<number | null> {
    const key = scope + hash;
    const existing = this.submissions.get(key);
    if (existing) return existing;
    const submission = this.findOrAdd(token, hash, signal).finally(() => this.submissions.delete(key));
    this.submissions.set(key, submission);
    return submission;
  }

  private async activeTorrent(token: string, hash: string, signal: AbortSignal): Promise<number | null> {
    const previous = (await this.client.list(token, signal, true)).map(object).filter((entry) =>
      entry && identifiesTorrent(entry, hash) && number(entry.id));
    if (previous.length > 1) throw new Error('The public torrent has ambiguous account entries.');
    const found = previous[0];
    if (found && number(found.id)) return found.id;
    return null;
  }

  private async findOrAdd(token: string, hash: string, signal: AbortSignal): Promise<number | null> {
    const active = await this.activeTorrent(token, hash, signal);
    if (active !== null) return active;
    let added;
    try {
      added = object(await this.client.createPublicTorrent(token, hash, signal));
    } catch (error) {
      if (error instanceof TorrentAlreadyQueued) return null;
      throw error;
    }
    if (number(added?.queued_id) || added?.queued === true) return null;
    if (!added || !identifiesTorrent(added, hash) || !number(added.torrent_id)) {
      throw new Error('TorBox did not confirm the selected public torrent.');
    }
    return added.torrent_id;
  }

  async acquire(id: string, update: (patch: Partial<GrabJob>) => void): Promise<string> {
    const scope = this.scope();
    for (;;) {
      const plan = this.stored(id);
      try {
        return await this.acquireSelected(id, update);
      } catch (error) {
        if (!(error instanceof RecordingMismatch) || !plan || scope !== this.scope()) throw error;
        const book = { authors: plan.metadata.authors, subtitle: plan.subtitle ?? null };
        const next = await this.find(id, scope, book, plan.edition, plan).catch(() => 'unavailable');
        this.stop.signal.throwIfAborted();
        if (next !== 'matched') throw error;
        update({ status: 'searching', progress: 0, message: 'Checking another release of the selected recording…' });
      }
    }
  }

  private acquireSelected(id: string, update: (patch: Partial<GrabJob>) => void): Promise<string> {
    const token = this.settings().torboxApiKey;
    const scope = this.scope();
    let waitingForTorrent = true;
    return this.publisher.acquire(this.publicationKey(id), async () => {
      const plan = this.stored(id);
      if (!plan || !this.isConfigured() || scope !== this.scope()) throw new Error('No approved public torrent.');
      const { release, metadata, edition } = plan;
      const signal = this.stop.signal;
      await new PublicProwlarr(this.settings(), signal).verifyIndexers(release.indexerId);
      if (scope !== this.scope()) throw new Error('The public source configuration changed.');
      let torrentId = plan.torrentId ?? (plan.queued ? null : await this.ensureTorrent(scope, token, release.hash, signal));
      if (torrentId === null) {
        this.db.prepare('UPDATE torbox_public_grabs SET plan = ? WHERE job_id = ? AND scope = ?')
          .run(JSON.stringify({ ...plan, queued: true }), id, scope);
        const firstPass = (release.seeders ?? 0) >= firstPassSeeders;
        update({ status: firstPass ? 'downloading' : 'searching', progress: 0,
          message: firstPass ? 'Queued at TorBox. Waiting for a download slot…'
            : 'Fallback queued at TorBox. Waiting for a slot to verify and import the recording…' });
        let missing = 0;
        let lookupFailures = 0;
        while (torrentId === null) {
          signal.throwIfAborted();
          if (scope !== this.scope()) throw new Error('The public source configuration changed.');
          // Queue IDs differ from active torrent IDs. Only the approved hash identifies both.
          try {
            if (await this.client.isQueued(token, release.hash, signal)) missing = 0;
            else {
              torrentId = await this.activeTorrent(token, release.hash, signal);
              if (torrentId === null) missing++;
            }
            lookupFailures = 0;
          } catch (error) {
            signal.throwIfAborted();
            if (++lookupFailures >= 4) throw error;
          }
          if (missing >= 4) {
            this.db.prepare('UPDATE torbox_public_grabs SET plan = ? WHERE job_id = ? AND scope = ?')
              .run(JSON.stringify({ ...plan, queued: false }), id, scope);
            throw new AcquisitionError('The selected torrent left the TorBox queue without starting.');
          }
          if (torrentId === null) await delay(this.pollIntervalMs * 12, undefined, { signal });
        }
      }
      if (plan.torrentId === undefined) {
        this.db.prepare('UPDATE torbox_public_grabs SET plan = ? WHERE job_id = ? AND scope = ?')
          .run(JSON.stringify({ ...plan, queued: false, torrentId }), id, scope);
      }

      const deadline = Date.now() + 30 * 60_000;
      let consecutiveLookupFailures = 0;
      while (Date.now() < deadline) {
        const raw = object(await this.client.byId(token, torrentId, signal, true).catch(() => null));
        signal.throwIfAborted();
        if (!raw && ++consecutiveLookupFailures < 4) {
          await delay(this.pollIntervalMs, undefined, { signal });
          continue;
        }
        if (!raw || raw.id !== torrentId || !identifiesTorrent(raw, release.hash)) {
          throw new Error('TorBox did not return the selected public torrent.');
        }
        consecutiveLookupFailures = 0;
        if (raw.download_finished === true) {
          const entry = torrent(raw);
          const files = entry && orderedFiles(entry, edition);
          if (!files) throw new RecordingMismatch('The public torrent did not provide a complete audiobook.');
          waitingForTorrent = false;
          const recording: StagedRecording = {
            verifyNarrators: plan.verifyNarrators,
            minutes: edition.minutes, graphicAudio: edition.isGraphicAudio,
            abridged: edition.isUnabridged ? false : (edition.abridgmentKnown ? true : null),
            metadata: { ...metadata, language: edition.language },
            files: files.map(({ id, bytes, extension }) => ({
              bytes, extension, open: (transferSignal) => this.client.open(token, torrentId, id, transferSignal),
            })),
          };
          return recording;
        }
        const progress = typeof raw.progress === 'number' && Number.isFinite(raw.progress)
          ? Math.max(0, Math.min(99, Math.floor(raw.progress * 100))) : 0;
        update({ status: 'downloading', progress, message: 'Downloading the public audiobook through TorBox…' });
        await delay(this.pollIntervalMs, undefined, { signal });
      }
      throw new AcquisitionError('TorBox has not completed the public audiobook.');
    }, (patch) => update(!waitingForTorrent && patch.status === 'downloading'
      ? { ...patch, status: 'processing', progress: 100 }
      : patch));
  }

  verifyForListener(id: string, itemId: string, token: string): Promise<boolean> {
    return this.publisher.verifyForListener(this.publicationKey(id), itemId, token);
  }

  async close(): Promise<void> {
    this.stop.abort();
    await Promise.allSettled(this.preparing.values());
    await this.publisher.close();
  }
}
