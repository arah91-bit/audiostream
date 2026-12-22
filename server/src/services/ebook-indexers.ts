import { access } from 'node:fs/promises';
import { hash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, Edition } from '@audiostream/shared';
import type { AppConfig, PersonalImportConfig } from '../config.js';
import { PersonalProwlarr, type PersonalRelease } from '../clients/personal-prowlarr.js';
import { firstPassSeeders, PublicProwlarr, type PublicRelease } from '../clients/public-prowlarr.js';
import { LocalSabnzbd } from '../clients/local-sabnzbd.js';
import { createQBittorrentAdapter } from '../clients/local-qbittorrent.js';
import { searchSelection, indexerPriorities } from '../db/indexer-priorities.js';
import { hasEnglishProse, languageKey } from './ebook-language.js';
import { ebookLimit, validateEbook, type EbookFile } from './ebook-files.js';
import { checkDownloadMount } from './download-mount.js';
import { readWithRecovery } from './ebook-storage.js';
import { collectionBooks } from './ebook-collections.js';
import { normalizeKey } from './grouping.js';
import { normalizeEbookBook } from './ebook-query.js';
import { compareEbookChoices, diverseEbookChoices } from './ebook-ranking.js';
import { ebookMatch, completedEbook } from './ebook-releases.js';
export interface PersonalDownloader {
  find(tag: string): Promise<string | null>;
  add(tag: string, payload: string | Uint8Array<ArrayBuffer>): Promise<string | void>;
  inspect(id: string): Promise<{ progress: number; storage?: string } | null>;
}

type FoundEbook = { file: EbookFile; source: string };
type CollectionSearch = () => Promise<FoundEbook | undefined>;
type Settings = Readonly<Record<string,string>>;
type StoryProof = (file: EbookFile, title: string) => Promise<EbookFile | undefined>;
interface StageListings {
  torrent?: Promise<PersonalRelease[]>;
  usenet?: Promise<PersonalRelease[]>;
  public?: Promise<PublicRelease[]>;
}

interface AudioProof {
  extractStory?: StoryProof;
  requireSpeech?: boolean;
  volume?: boolean;
  // All volumes from a single manifest can share the series search.
  seriesSearch?: { query: string; listings: Map<string, StageListings> };
  key: string;
  verify(file: EbookFile): Promise<boolean>;
}

interface Release {
  title: string;
  provider: string;
  size?: number;
  priority: number;
  identity: string;
  downloaderUrl: string;
  mapping: PersonalImportConfig;
  client: PersonalDownloader;
  source: string;
  payload(): Promise<string | Uint8Array<ArrayBuffer>>;
}

const attemptLimit = 3;

// Charge one attempt for a failed transfer or distinct file. A mirror can
// be recognized with certainty only after reading it. Bound those extra
// transfers too, across all providers, fallback searches and collections.
class Attempts {
  readonly seen = new Set<string>();
  private readonly copies = new Set<string>();
  private duplicates = 0;

  get remaining() {
    return Math.min(attemptLimit - (this.seen.size - this.duplicates), 2 * attemptLimit - this.seen.size);
  }

  duplicate(bytes: Buffer) {
    const digest = hash('sha256', bytes);
    if (this.copies.has(digest)) {
      this.duplicates++;
      return true;
    }
    this.copies.add(digest);
    return false;
  }
}

function oversized(file: EbookFile, minutes: number | null) {
  if (!minutes || minutes <= 0 || file.chapters.length < 2) return false;
  // Above four words per second the text likely includes other works.
  let words = 0;
  for (const chapter of file.chapters) {
    for (const paragraph of chapter.paragraphs) {
      words += paragraph.match(/\S+/gu)?.length ?? 0;
      if (words > minutes * 240) return true;
    }
  }
  return false;
}

// Batch jobs use separate EbookIndexers instances with a common database.
// Only the downloader's ID is shared. Readers still verify their own copy.
const submissions = new WeakMap<DatabaseSync, Map<string, Promise<string>>>();

export class EbookIndexers {
  private jobs = new Map<string, Promise<FoundEbook | undefined>>();
  private stop = new AbortController();

  constructor(private db: DatabaseSync, private settings: () => Settings, private config: AppConfig,
    private options: {
      epubOnly?: boolean;
      // For batches, keep requests to general-purpose sites down when the
      // preferred indexer or a dedicated NZB search has a usable result.
      stagedSearch?: boolean;
      extractStory?: StoryProof;
      report?: (event: string, detail: string) => void;
      stallMs?: number;
      confirmAudio?: (file: EbookFile, exact: boolean) => Promise<boolean>;
    } = {}) {}

  close() { this.stop.abort(); }

  find(original: CatalogBook, edition: Edition, proof?: AudioProof) {
    const book = normalizeEbookBook(original);
    const key = JSON.stringify([book.title, book.subtitle, book.authors, book.series, edition.language,
      proof?.key, proof?.requireSpeech, proof?.volume, proof?.seriesSearch?.query]);
    const existing = this.jobs.get(key);
    if (existing) return existing;
    const job = this.seek(book, edition, proof).finally(() => this.jobs.delete(key));
    this.jobs.set(key, job);
    return job;
  }

  private findOrAdd(row: Release, tag: string, signal: AbortSignal) {
    let pending = submissions.get(this.db);
    if (!pending) {
      pending = new Map();
      submissions.set(this.db, pending);
    }
    const key = JSON.stringify([row.downloaderUrl, tag]);
    const existing = pending.get(key);
    if (existing) return existing;
    const request = this.submit(row, tag, signal).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  private async submit(row: Release, tag: string, signal: AbortSignal) {
    const id = await row.client.find(tag);
    this.options.report?.(id ? 'reuse' : 'submit', row.source + ' ' + row.title.slice(0, 140));
    if (id) return id;
    const payload = await row.payload();
    signal.throwIfAborted();
    const added = await row.client.add(tag, payload);
    if (added) return added;
    // qBittorrent acknowledges the request before its tag is visible.
    for (let poll = 0; poll <= 5; poll++) {
      if (poll) await wait(5000, undefined, { signal });
      const found = await row.client.find(tag);
      if (found) return found;
    }
    throw new Error('Downloader did not confirm the ebook job');
  }

  private async seek(book: CatalogBook, edition: Edition, proof?: AudioProof) {
    const tried = new Attempts();
    let failure: unknown;
    let checked = false;
    // Before spending the last attempt on another direct listing, look for
    // evidence of a parent collection. If there is none, keep the direct slot.
    const collection: CollectionSearch = async () => {
      if (checked || !tried.remaining || proof?.volume) return;
      checked = true;
      const result = await this.searchCollections(book, edition, tried, proof).catch(error => { failure = error; });
      this.stop.signal.throwIfAborted();
      return result || undefined;
    };
    const result = await this.acquire(book, edition, tried, proof, { collection }).catch(error => { failure = error; });
    if (result) return result;
    this.stop.signal.throwIfAborted();
    const story = await collection();
    if (story) return story;
    if (failure) throw failure;
  }

  private async searchCollections(book: CatalogBook, edition: Edition, tried: Attempts, proof?: AudioProof) {
    let failure: unknown;
    const extract = proof?.extractStory ?? this.options.extractStory;
    const path = process.env.EBOOK_ANNA_INDEX?.trim();
    const settings = this.settings();
    const allowed = searchSelection(this.db, 'personal');
    if (tried.remaining && extract && path && edition.minutes && edition.minutes <= 180 && book.authors.length === 1 &&
        book.authors[0].trim() && allowed(0) && settings.webReaderEnabled !== 'false' &&
        settings.personalProwlarrUrl && settings.personalProwlarrApiKey && this.config.personalTorrentImport && settings.qBittorrentUrl) {
      const priority = indexerPriorities(this.db, 'personal');
      const connection = new PersonalProwlarr(settings, this.stop.signal);
      // Search by author for missing short stories. Author-only results are
      // never submitted directly. Require independent evidence of contents.
      const rows = await connection.search('torrent', book.authors[0].slice(0, 200),
        id => allowed(id) && priority(id) < 25, 7020);
      for (const parent of collectionBooks(path, book, rows.map(r => r.title))) {
        if (!tried.remaining) break;
        this.options.report?.('collection', parent.title);
        const story = { title: book.title, extract };
        const found = await this.acquire(parent, edition, tried, proof, { story }).catch(error => { failure = error; });
        if (found) return found;
        this.stop.signal.throwIfAborted();
      }
    }
    if (failure) throw failure;
  }

  private async acquire(book: CatalogBook, edition: Edition, tried: Attempts, proof: AudioProof | undefined,
    { fallback, story, collection }: {
      fallback?: boolean;
      story?: { title: string; extract: StoryProof };
      collection?: CollectionSearch;
    }): Promise<FoundEbook | undefined> {
    const confirm = this.options.confirmAudio ?? (proof && (async (file: EbookFile, exact: boolean) =>
      (exact && !proof.requireSpeech) || proof.verify(file)));
    const settings = this.settings();
    if (!book.authors[0]?.trim() || !book.title.trim() || settings.webReaderEnabled === 'false') return;
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(20 * 60_000)]);
    // Mislabeled recordings can repeat the title in the author field. Never
    // accept these candidates without validating them against the recording.
    const pieces = book.title.split(/\s+[-–—]\s+/);
    const repeated = confirm && pieces.length >= 3 && pieces.at(-1) === book.authors[0] &&
      book.authors[0].length >= 10 && book.series.some(s => s.title && pieces.at(-2)?.endsWith(s.title));
    if (repeated) book = { ...book, title: book.authors[0] };
    const versus = book.title.split(/\s+(?:versus|vs\.?)\s+/i).at(-1)!;
    const main = versus.split(': ')[0].replace(/[, ]+vol(?:ume)?\.?\s*\d+$/i,'');
    const match = ebookMatch(book, edition);
    const title = confirm && main.length >= 7 && !match.matchesAuthor(main) ? main : book.title;
    const query = proof?.seriesSearch?.query || (repeated || title.toLowerCase().endsWith(' ' + book.authors[0].toLowerCase())
      ? title : title + ' ' + book.authors[0]).slice(0, 400);
    const torrent = settings.qBittorrentUrl && this.config.personalTorrentImport;
    const series = proof?.seriesSearch;
    const key = fallback ? 'fallback' : 'primary';
    // Only raw search rows may outlive a volume's deadline. Recreate
    // download clients and payload callbacks with this request's signal.
    const listings: StageListings = series?.listings.get(key) ?? {};
    series?.listings.set(key, listings);
    const searches: Promise<Release[]>[] = [];
    const usenet = settings.sabnzbdUrl && this.config.sabnzbdImport;
    const personal = searchSelection(this.db, 'personal');
    if (personal(0) && settings.personalProwlarrUrl && settings.personalProwlarrApiKey) {
      const priority = indexerPriorities(this.db, 'personal');
      const connection = new PersonalProwlarr(settings, signal);
      for (const protocol of ['usenet', 'torrent'] as const) {
        const mapping = protocol === 'usenet' ? usenet : torrent;
        if (!mapping || (fallback && protocol === 'usenet')) continue;
        const permitted = (id: number) => personal(id) && (protocol === 'usenet' || !this.options.stagedSearch ||
          (fallback ? priority(id) >= 25 : priority(id) < 25));
        const client = protocol === 'usenet' ? new LocalSabnzbd(settings, signal)
          : createQBittorrentAdapter(settings, mapping, signal);
        listings[protocol] ??= connection.search(protocol, query, permitted, 7020).catch(error => {
          delete listings[protocol];
          throw error;
        });
        searches.push(listings[protocol].then(rows => rows.filter(row => personal(row.indexerId)).map(row => ({
          title: row.title, size: row.size, priority: priority(row.indexerId),
          provider: protocol + ':' + row.indexerId,
          identity: JSON.stringify([protocol, row.indexerId, row.guid]), mapping, client,
          downloaderUrl: protocol === 'usenet' ? settings.sabnzbdUrl : settings.qBittorrentUrl,
          source: protocol === 'usenet' ? 'Prowlarr / SABnzbd' : 'Prowlarr / qBittorrent',
          payload: () => connection.payload(row),
        }))));
      }
    }
    const approved = searchSelection(this.db, 'public');
    if ((!this.options.stagedSearch || fallback) && torrent && approved(0) && PublicProwlarr.isConfigured(settings)) {
      const priority = indexerPriorities(this.db, 'public');
      const client = createQBittorrentAdapter(settings, torrent, signal);
      listings.public ??= new PublicProwlarr(settings, signal).search(query, approved, 7020)
        .then(result => result.releases).catch(error => {
          delete listings.public;
          throw error;
        });
      searches.push(listings.public.then(releases =>
        releases.filter(row => approved(row.indexerId) && (row.seeders ?? 0) >= firstPassSeeders).map(row => ({
          title: row.title, size: row.size, priority: priority(row.indexerId), identity: row.hash,
          provider: 'public:' + row.indexerId,
          mapping: torrent, client, downloaderUrl: settings.qBittorrentUrl, source: 'Public Prowlarr / qBittorrent',
          payload: async () => 'magnet:?xt=urn:btih:' + row.hash,
        }))));
    }
    const results = await Promise.allSettled(searches);
    signal.throwIfAborted();
    this.options.report?.('results', results.map(result => result.status === 'fulfilled' ? result.value.length : 'error').join('/'));
    const choices = results.flatMap(result => result.status === 'fulfilled' ? result.value : []).flatMap(row => {
      if (tried.seen.has(row.identity) || !row.size || !Number.isSafeInteger(row.size) || row.size < 1 || row.size > ebookLimit) return [];
      if (proof?.volume && !normalizeKey(row.title).includes(normalizeKey(book.title))) return [];
      const exact = repeated ? undefined : match.release(row.title);
      const expected = exact ?? (confirm && match.forSpeechCheck(row.title, Boolean(repeated)));
      if (!expected || ((story || proof?.requireSpeech || this.options.epubOnly) && expected.format !== 'epub')) return [];
      const tag = 'audiostream-ebook-' + hash('sha256', row.identity).slice(0, 32);
      return [{ row, expected, tag, exact: Boolean(exact) }];
    }).sort((a, b) => Number(b.exact) - Number(a.exact) || compareEbookChoices(a.expected, b.expected) || a.row.priority - b.row.priority);
    this.options.report?.('matches', String(choices.length));
    // A retry may return differently ranked listings. Reuse our own tagged
    // downloads before requesting another copy. Keep lookups bounded per client.
    const previous = new Map<string, string>();
    if (choices.length > 1) {
      const clients = new Set(choices.map(choice => choice.row.client));
      await Promise.all([...clients].map(async client => {
        const tags = new Set(choices.filter(choice => choice.row.client === client).map(choice => choice.tag));
        for (const tag of [...tags].slice(0, 3)) {
          signal.throwIfAborted();
          const id = await client.find(tag).catch(() => null);
          if (id) previous.set(tag, id);
        }
      }));
    }
    const failedProviders = new Set<string>();
    let searchedFallback = false;
    const alternate = !story && this.options.stagedSearch && !fallback && torrent ? async () => {
      searchedFallback = true;
      return this.acquire(book, edition, tried, proof, { fallback: true, collection });
    } : undefined;
    for (const { row, expected, tag, exact } of diverseEbookChoices(choices, previous, failedProviders)) {
      if (tried.seen.has(row.identity)) continue;
      if (collection && tried.remaining === 1 && !previous.has(tag)) {
        const found = await collection();
        if (found) return found;
      }
      // If the preferred indexer repeatedly failed to deliver, offer the
      // final slot to another route. Keep this listing if none were found.
      if (tried.remaining === 1 && alternate && !searchedFallback && !previous.has(tag) && failedProviders.has(row.provider)) {
        const found = await alternate().catch(() => undefined);
        signal.throwIfAborted();
        if (found) return found;
      }
      if (!tried.remaining) break;
      if (tried.seen.has(row.identity)) continue;
      tried.seen.add(row.identity);
      let delivered = false;
      try {
        signal.throwIfAborted();
        const onWait = () => this.options.report?.('storage', 'Waiting for the completed download folder');
        await readWithRecovery(signal, async () => {
          await checkDownloadMount(row.mapping.completedDirectory);
          await access(row.mapping.completedDirectory);
        }, onWait);
        const id = previous.get(tag) ?? await this.findOrAdd(row, tag, signal);
        if (previous.has(tag)) this.options.report?.('reuse', row.source + ' ' + row.title.slice(0, 140));
        let progress = -1;
        let changed = Date.now();
        for (let poll = 0; ; poll++) {
          const status = await row.client.inspect(id);
          if (status?.storage) {
            const storage = status.storage;
            const bytes = await readWithRecovery(signal,
              () => completedEbook(row.mapping, storage, expected.format, signal), onWait);
            if (tried.duplicate(bytes)) {
              delivered = true;
              this.options.report?.('duplicate', 'Already checked these ebook bytes');
              break;
            }
            if (!story && (!confirm || expected.format !== 'epub')) return { file: await match.validate(bytes, expected), source: row.source };
            const file = await validateEbook(bytes);
            delivered = true;
            const lang = languageKey(file.language);
            const wanted = languageKey(edition.language) || 'en';
            const conflict = Boolean(lang && lang !== wanted);
            if (file.format !== 'epub' || (conflict && (wanted !== 'en' || !hasEnglishProse(file.chapters)))) {
              throw new Error('Unexpected ebook format or language');
            }
            const extract = story?.extract ?? proof?.extractStory ?? this.options.extractStory;
            const oversizedCollection = !story && Boolean(extract) && oversized(file, edition.minutes);
            if (!story && confirm) {
              // A disputed language, oversized collection or mandatory proof
              // must never qualify for metadata-only acceptance.
              const strict = !conflict && !oversizedCollection && !proof?.requireSpeech && exact &&
                Boolean(edition.isGraphicAudio === true || (file.publicationTitle && file.creator)) &&
                Boolean(lang || expected.labeled || wanted === 'en') &&
                (!file.publicationTitle || match.matchesTitle(file.publicationTitle)) &&
                (!file.creator || match.matchesAuthor(file.creator));
              if (await confirm(file, strict)) {
                return { file: conflict ? { ...file, language: wanted } : file, source: row.source };
              }
              if (!oversizedCollection) throw new Error('No matching speech in ebook');
            }
            const excerpt = await extract?.(conflict ? { ...file, language: wanted } : file, story?.title ?? book.title);
            if (!excerpt || (conflict && !hasEnglishProse(excerpt.chapters))) throw new Error('No verified story in this collection');
            return { file: excerpt, source: row.source + ' (collection)' };
          }
          if (status && status.progress > progress) {
            progress = status.progress;
            changed = Date.now();
          }
          if (Date.now() - changed > (this.options.stallMs ?? 120_000)) {
            this.options.report?.('stalled', row.source);
            break;
          }
          if (!status && poll >= 5) break;
          await wait(5000, undefined, { signal });
        }
      } catch (error) {
        this.options.report?.('rejected', error instanceof Error && /^[A-Za-z ,.'-]{1,130}$/.test(error.message)
          ? error.message : 'download or file error');
        signal.throwIfAborted();
      } finally {
        if (!delivered) failedProviders.add(row.provider);
      }
    }
    if (tried.remaining && alternate && !searchedFallback && !this.stop.signal.aborted) {
      const other = await alternate();
      if (other) return other;
    }
    if (tried.seen.size || results.some(result => result.status === 'rejected')) throw new Error('Ebook indexer acquisition failed');
  }
}
