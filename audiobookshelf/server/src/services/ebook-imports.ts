import type { DatabaseSync } from 'node:sqlite';
import { applyReadyGrabToBook, type CatalogBook, type EbookChapter, type EbookImport, type Edition, type OwnerEbookImport } from '@audiostream/shared';
import type { AbsClient } from '../clients/abs.js';
import type { PushbulletAlerts } from './pushbullet.js';
import { publicEbookDelivery } from './anna-delivery.js';
import { verifyAlignment, verifyFlexibleAlignment } from './ebook-alignment.js';
import { checkRecording, findRecordingCompanions, saveVolumes, type Candidate, type Manifest } from './ebook-companions.js';
import { readResponse, validateEbook, type EbookFile } from './ebook-files.js';
import { audioParts } from './ebook-parts.js';
import { ebookFromManifest } from './ebook-query.js';
import { searchEbookCatalog, type EbookCatalog } from './ebook-sources.js';
import { recordingRevision, type PassageAnchor } from './passage-map.js';

interface VerifiedAlignment {
  itemId: string;
  revision: string;
  audioRevision: string;
  anchors: PassageAnchor[];
  story?: EbookFile;
}

interface ImportRow {
  user_id: string;
  book_id: string;
  updated_at: number;
  book_json: string;
  edition_json: string;
  status: EbookImport['status'];
  revision: string | null;
  source: string | null;
  format: 'epub' | 'pdf' | null;
  attached_item_id: string | null;
  parent_id?: string;
  ordinal: number;
  total: number;
  start_seconds: number;
  end_seconds: number;
}

function toImport(row: ImportRow): EbookImport {
  const { status, revision, source, format } = row;
  const book = JSON.parse(row.book_json) as CatalogBook;
  const edition = JSON.parse(row.edition_json) as Edition;
  return {
    book: row.attached_item_id ? applyReadyGrabToBook(book, {
      id: '', asins: edition.asins, title: book.title, status: 'ready',
      progress: 100, message: null, libraryItemId: row.attached_item_id,
    }) : book,
    status,
    ...(row.parent_id && { volume: { parentId: row.parent_id, number: row.ordinal, total: row.total,
      start: row.start_seconds, end: row.end_seconds } }),
    ...(revision && source && format ? { asset: { revision, source, format } } : {}),
  };
}

const selection = `SELECT ebook_imports.*, ebook_assets.format, parent_id, ordinal, total, start_seconds, end_seconds FROM ebook_imports
                   LEFT JOIN ebook_volumes USING (user_id, book_id)
                   LEFT JOIN ebook_assets USING (revision)`;

const failureReasons: Record<OwnerEbookImport['status'], string> = {
  failed: 'The ebook search or download failed.',
  unavailable: 'No matching ebook was found.',
  'needs-review': 'The ebook edition needs review.',
};

export class EbookImports {
  private readonly running = new Map<string, Promise<void>>();
  private readonly manual = new Set<string>();
  private readonly shutdown = new AbortController();
  private alignmentQueue: Promise<unknown> = Promise.resolve();
  private closing = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly abs: AbsClient,
    private readonly catalogs: EbookCatalog[],
    private readonly indexers?: Pick<import('./ebook-indexers.js').EbookIndexers, 'find' | 'close'>,
    private readonly settings?: () => Readonly<Record<string, string>> | undefined,
    private readonly alerts?: PushbulletAlerts,
    private readonly listenerUrl?: () => string | undefined,
  ) {}

  private row(user: string, id: string) {
    return this.db.prepare(`${selection} WHERE user_id = ? AND book_id = ?`).get(user, id) as ImportRow | undefined;
  }

  unresolved(): OwnerEbookImport[] {
    const rows = this.db.prepare(`
      SELECT user_id, book_id, updated_at, status, book_json, edition_json FROM ebook_imports
      WHERE status IN ('failed', 'unavailable', 'needs-review') ORDER BY updated_at DESC
    `).all() as unknown as (ImportRow & { status: OwnerEbookImport['status'] })[];
    return rows.map((row) => {
      const { title, authors } = JSON.parse(row.book_json) as CatalogBook;
      const { primaryAsin } = JSON.parse(row.edition_json) as Edition;
      return {
        userId: row.user_id, bookId: row.book_id, updatedAt: row.updated_at,
        status: row.status, title, authors, asin: primaryAsin,
      };
    });
  }

  async importUrl(user: string, id: string, updatedAt: number, url: URL) {
    const key = JSON.stringify([user, id]);
    const current = () => {
      if (this.closing || this.running.has(key)) return false;
      const row = this.row(user, id);
      return row?.updated_at === updatedAt && Object.hasOwn(failureReasons, row.status);
    };
    if (!current() || this.manual.has(key)) return 'conflict';
    this.manual.add(key);
    let file: EbookFile;
    try {
      const response = await publicEbookDelivery(url, AbortSignal.timeout(30_000));
      file = await validateEbook(await readResponse(response));
    } catch {
      // Direct links may include signed tokens. Do not surface the URL or upstream errors.
      return 'invalid';
    } finally {
      this.manual.delete(key);
    }
    // A listener retry or a late audiobook attachment can win the race.
    if (!current()) return 'conflict';
    this.publish(user, '', id, 'Manual import', file);
    return file.format;
  }

  readerAsset(user: string, id: string) {
    const row = this.row(user, id);
    return row?.status === 'ready' && row.revision
      ? { revision: row.revision, format: row.format, itemId: row.attached_item_id } : null;
  }

  passagePair(user: string, id: string) {
    const row = this.row(user, id);
    return row?.status === 'ready' && row.revision && row.attached_item_id && (row.format === 'epub' || row.format === 'pdf')
      ? { itemId: row.attached_item_id, revision: row.revision } : null;
  }

  async openAttachment(user: string, token: string, itemId: string): Promise<EbookImport | null> {
    const id = `attached::${itemId}`;
    const asset = this.db.prepare('SELECT revision FROM attached_ebooks WHERE item_id = ?').get(itemId) as { revision: string } | undefined;
    if (!asset) return null;
    const manifest = await this.abs.getAudioManifest(token, itemId, AbortSignal.timeout(5000)).catch(() => null);
    if (!manifest) return null;
    const { session } = manifest;
    const asin = manifest.asin ?? itemId;
    const edition: Edition = {
      primaryAsin: asin, asins: [asin], title: session.title, narrators: manifest.narrators,
      isGraphicAudio: false, isUnabridged: true, isUsaRegion: false, releaseDate: null,
      minutes: session.duration / 60, partCount: 1, coverUrl: session.coverUrl, libraryItemId: itemId,
    };
    const book: CatalogBook = {
      id, title: session.title, subtitle: null, authors: session.authors ?? [],
      series: session.series ?? [], summary: null, coverUrl: session.coverUrl, inLibrary: true,
      libraryItemId: itemId, defaultEdition: edition, editions: [edition],
    };
    const previous = this.passagePair(user, id);
    this.db.prepare(`
      INSERT INTO ebook_imports (user_id, book_id, book_json, edition_json, status, source, revision, attached_item_id, updated_at)
      VALUES (?, ?, ?, ?, 'ready', 'Owner attachment', ?, ?, ?)
      ON CONFLICT(user_id, book_id) DO UPDATE SET revision = excluded.revision, book_json = excluded.book_json
    `).run(user, id, JSON.stringify(book), JSON.stringify(edition), asset.revision, itemId, Date.now());
    if (previous?.revision !== asset.revision) this.queueAlignment(user, token, id);
    return toImport(this.row(user, id)!);
  }

  list(user: string, token: string): EbookImport[] {
    const rows = this.db.prepare(`${selection} WHERE user_id = ? ORDER BY updated_at DESC`).all(user) as unknown as ImportRow[];
    return rows.map((row) => {
      const item = toImport(row);
      if (row.status === 'searching') this.run(user, token, item.book.id);
      return item;
    });
  }

  start(user: string, token: string, book: CatalogBook, edition: Edition): EbookImport {
    this.db.prepare(`
      INSERT INTO ebook_imports (user_id, book_id, book_json, edition_json, status, updated_at, attached_item_id)
      VALUES (?, ?, ?, ?, 'searching', ?, ?)
      ON CONFLICT(user_id, book_id) DO UPDATE SET
        edition_json = excluded.edition_json, book_json = excluded.book_json,
        status = 'searching', updated_at = MAX(ebook_imports.updated_at + 1, excluded.updated_at),
        attached_item_id = COALESCE(excluded.attached_item_id, CASE WHEN edition_json = excluded.edition_json THEN attached_item_id END)
      WHERE status NOT IN ('ready', 'searching')
    `).run(user, book.id, JSON.stringify(book), JSON.stringify(edition), Date.now(), edition.libraryItemId || null);
    const row = this.row(user, book.id)!;
    this.run(user, token, row.parent_id ?? book.id);
    return toImport(row);
  }

  retry(user: string, token: string, id: string): EbookImport | null {
    const row = this.row(user, id);
    if (!row) return null;
    return this.start(user, token, JSON.parse(row.book_json), JSON.parse(row.edition_json));
  }

  attached(user: string, token: string, bookId: string, asin: string, itemId: string) {
    if (this.closing) return;
    const row = this.row(user, bookId);
    if (!row || row.attached_item_id === itemId) return;
    const edition = JSON.parse(row.edition_json) as Edition;
    if (edition.primaryAsin !== asin) return;
    this.db.prepare(`UPDATE ebook_imports SET attached_item_id = ?, updated_at = MAX(updated_at + 1, ?)
                    WHERE user_id = ? AND book_id = ?`).run(itemId, Date.now(), user, bookId);
    if (row.status === 'ready') this.queueAlignment(user, token, bookId);
    else this.run(user, token, bookId, row.status !== 'searching');
  }

  asset(user: string, id: string) {
    return this.db.prepare(`
      SELECT format, bytes, chapters_json FROM ebook_imports JOIN ebook_assets USING (revision)
      WHERE user_id = ? AND book_id = ? AND status = 'ready'
    `).get(user, id) as { format: 'epub' | 'pdf'; bytes: Uint8Array; chapters_json: string } | undefined;
  }

  chapters(user: string, id: string): EbookChapter[] | undefined {
    const row = this.db.prepare(`
      SELECT chapters_json FROM ebook_imports JOIN ebook_assets USING (revision)
      WHERE user_id = ? AND book_id = ? AND status = 'ready' AND format = 'epub'
    `).get(user, id) as { chapters_json: string } | undefined;
    return row && JSON.parse(row.chapters_json);
  }

  async readerChapters(user: string, id: string, token?: string): Promise<EbookChapter[] | undefined> {
    // A partial set stays readable. Recheck missing titles on a later open,
    // with a one-day cooldown across volumes and process restarts.
    if (token && this.fineSettings()) {
      const parent = this.row(user, id)?.parent_id;
      if (parent) {
        const stamp = this.db.prepare(`UPDATE ebook_imports SET updated_at=? WHERE user_id=? AND book_id=?
          AND updated_at < ? AND status='ready' AND EXISTS (
            SELECT 1 FROM ebook_volumes WHERE user_id=? AND parent_id=? GROUP BY total HAVING COUNT(*) < total
          )`).run(Date.now(), user, parent, Date.now() - 86_400_000, user, parent);
        if (stamp.changes) this.run(user, token, parent);
      }
    }
    // The owner import has no listener credentials. Align on authenticated open.
    if (token && this.row(user, id)?.source === 'Manual import') this.queueAlignment(user, token, id);
    const chapters = this.chapters(user, id);
    if (!chapters || chapters.every((chapter) => chapter.epub?.label)) return chapters;
    const old = this.asset(user, id);
    if (!old) return chapters;
    try {
      const refreshed = await validateEbook(Buffer.from(old.bytes));
      // Published word positions are tied to the original paragraph sequence.
      if (chapters.length !== refreshed.chapters.length || chapters.some((chapter, index) =>
        JSON.stringify(chapter.paragraphs) !== JSON.stringify(refreshed.chapters[index].paragraphs))) return chapters;
      this.db.prepare('UPDATE ebook_assets SET chapters_json = ? WHERE revision = ?')
        .run(JSON.stringify(refreshed.chapters), refreshed.revision);
      return refreshed.chapters;
    } catch {
      return chapters;
    }
  }

  async close() {
    this.closing = true;
    this.shutdown.abort();
    this.indexers?.close();
    await Promise.allSettled([this.alignmentQueue, ...this.running.values()]);
  }

  private async audioManifest(token: string, itemId: string) {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(8000)]);
    const manifest = await this.abs.getAudioManifest(token, itemId, signal);
    const libraryId = this.settings?.()?.absLibraryId;
    if (manifest.id !== itemId || manifest.session.libraryItemId !== itemId ||
        (libraryId && libraryId !== manifest.libraryId)) return;
    return manifest;
  }

  private fineSettings() {
    if (this.closing) return;
    const settings = this.settings?.();
    if (settings?.passageSyncMode === 'fine' && settings.speechUrl && settings.webReaderEnabled !== 'false') return settings;
  }

  private saveAlignment({ itemId, revision, audioRevision, anchors }: VerifiedAlignment) {
    this.db.prepare(`INSERT OR IGNORE INTO passage_maps (item_id, ebook_revision, audio_revision, anchors_json)
                     VALUES (?, ?, ?, ?)`).run(itemId, revision, audioRevision, JSON.stringify(anchors));
  }

  // Uncertain candidates wait for proof. Exact matches are already readable
  // and only load their text from storage when the speech service is free.
  private queueAlignment(user: string, token: string, id: string, candidate?: Candidate & { itemId: string; original?: Manifest }, prefetched?: Manifest) {
    if (this.closing || !token || !this.settings || (candidate && candidate.file.format !== 'epub')) return;
    const pair = candidate ? { itemId: candidate.itemId, revision: candidate.file.revision } : this.passagePair(user, id);
    if (!pair) return;
    const { itemId, revision } = pair;
    const job = this.alignmentQueue.then(async () => {
      const active = () => {
        const settings = this.fineSettings();
        if (!settings) return;
        const current = this.row(user, id);
        if (current?.attached_item_id !== itemId) return;
        if (candidate) {
          const fillingSet = candidate.part && current.status === 'ready' && current.parent_id === id;
          if (current.status !== 'searching' && !fillingSet) return;
        } else if (current.status !== 'ready' || current.revision !== revision || current.parent_id) return;
        return settings;
      };
      const settings = active();
      if (!settings) return;
      const manifest = candidate?.original ?? (prefetched?.id === itemId ? prefetched : await this.audioManifest(token, itemId));
      if (!manifest || !active()) return;
      const audioRevision = recordingRevision(manifest.session, manifest.trackSizes);
      if (!candidate && this.db.prepare(`SELECT 1 FROM passage_maps WHERE item_id = ? AND ebook_revision = ? AND audio_revision = ?`)
        .get(itemId, revision, audioRevision)) return;

      const chapters = candidate?.file.chapters ?? this.chapters(user, id);
      if (!chapters) return;
      const { speechUrl, speechProvider, speechModel, ollamaUrl, ollamaModel } = settings;
      const speech = { absApiKey: token, speechUrl, speechProvider, speechModel, ollamaUrl, ollamaModel };
      const matched = candidate ? await checkRecording(this.abs, speech, manifest, candidate, this.shutdown.signal) : undefined;
      if (candidate && !matched) return;
      const story = matched?.file;
      const text = { format: 'epub' as const, chapters };
      let anchors = matched?.anchors ?? await verifyAlignment(this.abs, speech, manifest, text, this.shutdown.signal);
      if (!candidate && !anchors.length) anchors = await verifyFlexibleAlignment(this.abs, speech, manifest, text, this.shutdown.signal);
      if (anchors.length < 3 || !active()) return;
      const latest = await this.audioManifest(token, itemId);
      if (!latest || !active() || recordingRevision(latest.session, latest.trackSizes) !== audioRevision) return;
      const verified = { itemId, revision: story?.revision ?? revision, audioRevision, anchors, story };
      if (candidate) return verified;
      this.saveAlignment(verified);
    }).catch(() => undefined);
    this.alignmentQueue = job;
    return job;
  }

  private run(user: string, token: string, id: string, attachmentOnly = false) {
    if (this.closing) return;
    const key = JSON.stringify([user, id]);
    if (this.running.has(key)) return;
    const row = this.row(user, id);
    if (!row) return;
    if (row.status === 'ready') {
      if (row.parent_id !== id || !token || !this.fineSettings() || !row.attached_item_id) return;
      const count = this.db.prepare('SELECT count(*) AS n FROM ebook_volumes WHERE user_id=? AND parent_id=?').get(user, id);
      if (Number(count?.n) >= row.total) return;
    }
    const job = this.acquire(user, token, id, row, attachmentOnly)
      .catch(() => {
        if (!this.closing && row.status === 'searching') this.finish(user, id, 'failed');
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, job);
  }

  private finish(user: string, id: string, status: OwnerEbookImport['status']) {
    if (this.closing) return;
    // Notify only on the transition, never when polling or listing historical failures.
    const row = this.db.prepare(`UPDATE ebook_imports SET status = ?, updated_at = MAX(updated_at + 1, ?)
      WHERE user_id = ? AND book_id = ? AND status = 'searching' RETURNING book_json`)
      .get(status, Date.now(), user, id) as Pick<ImportRow, 'book_json'> | undefined;
    if (!row || !this.alerts?.enabled) return;
    const book = JSON.parse(row.book_json) as CatalogBook;
    const title = book.title.replace(/\s+/g, ' ').slice(0, 200);
    const author = book.authors[0]?.replace(/\s+/g, ' ').slice(0, 100);
    const base = this.listenerUrl?.();
    void this.alerts.send(
      `AudioStream ebook import failed — ${title}`,
      [author && `By ${author}`, failureReasons[status], 'Open Ebook imports in the owner dashboard to add a direct link.',
        base ? new URL('/setup#ebooks', base).href : '/setup#ebooks'].filter(Boolean).join('\n'),
    );
  }

  private publish(user: string, token: string, id: string, source: string, file: EbookFile, proof?: VerifiedAlignment, prefetched?: Manifest) {
    if (this.closing) return;
    if (proof && (proof.revision !== file.revision || this.row(user, id)?.attached_item_id !== proof.itemId)) {
      throw new Error('Ebook or recording changed during import');
    }
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT OR IGNORE INTO ebook_assets (revision, format, bytes, chapters_json) VALUES (?, ?, ?, ?)`)
        .run(file.revision, file.format, file.bytes, JSON.stringify(file.chapters));
      this.db.prepare(`UPDATE ebook_imports SET status = 'ready', revision = ?, source = ?, updated_at = ?
                      WHERE user_id = ? AND book_id = ?`)
        .run(file.revision, source, Date.now(), user, id);
      if (proof) this.saveAlignment(proof);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!proof) this.queueAlignment(user, token, id, undefined, prefetched);
  }

  private async acquire(user: string, token: string, id: string, row: ImportRow, attachmentOnly: boolean) {
    const book = JSON.parse(row.book_json) as CatalogBook;
    const edition = JSON.parse(row.edition_json) as Edition;
    const fillingSet = row.parent_id === id && row.status === 'ready';
    if (fillingSet) {
      if (!book.subtitle) return;
      book.title = book.subtitle;
      book.subtitle = null;
    }
    const lookedUp = attachmentOnly || row.attached_item_id ? null :
      await this.abs.findItemByAsinOrTitle(token, edition.primaryAsin, book.title, [], false).catch(() => null);
    if (lookedUp && !this.closing) {
      this.db.prepare(`UPDATE ebook_imports SET attached_item_id = COALESCE(attached_item_id, ?)
                      WHERE user_id = ? AND book_id = ?`).run(lookedUp, user, id);
    }
    const checked = new Set<string>();
    let failed = false;
    const currentAttachment = () => this.row(user, id)?.attached_item_id ?? lookedUp;
    const checkAttached = async () => {
      // A replacement can arrive while fetching or parsing the previous
      // file. The existing job owns retries for this book until it finishes.
      while (!this.closing && !fillingSet) {
        const item = currentAttachment();
        if (!item || checked.has(item)) return false;
        checked.add(item);
        try {
          const response = await this.abs.fetchAttachedEbook(token, item, book.title);
          if (!response) continue;
          const file = await validateEbook(await readResponse(response));
          if (this.closing || currentAttachment() !== item) continue;
          this.publish(user, token, id, 'Audiobookshelf', file);
          return true;
        } catch {
          failed = true;
        }
      }
      return false;
    };
    if (await checkAttached() || attachmentOnly || this.closing) return;

    const itemId = this.row(user, id)?.attached_item_id;
    const original = { ...book, defaultEdition: edition };
    const fine = Boolean(itemId && token && this.fineSettings());
    let manifest: Manifest | undefined;
    if (itemId && token && (fine || (book.id.startsWith('abs::') && edition.minutes && edition.minutes <= 90) ||
        book.series?.some(s => s?.title && (s.title === book.title || book.title.startsWith(s.title + ': '))) ||
        (book.authors.length === 1 && edition.narrators?.length === 1) ||
        /\b(?:Book\s+\d{1,3}|MAM)\s*$/i.test(book.title))) {
      manifest = await this.audioManifest(token, itemId).catch(() => undefined);
      if (this.closing) return;
    }
    if (fillingSet && (!manifest || !fine || !itemId || !audioParts(manifest.session, manifest.trackPaths).length)) return;
    const query = manifest ? ebookFromManifest(original, manifest.path, manifest.trackPaths?.[0], manifest.trackPaths?.at(-1)) : original;
    let needsReview = false;
    const lookup = async (target: CatalogBook, selected: Edition,
      proof?: Parameters<NonNullable<typeof this.indexers>['find']>[2]) => {
      const release = await this.indexers?.find(target, selected, proof).catch(() => {
        failed = true;
        return undefined;
      });
      if (this.closing || release) return release;
      for (const catalog of this.catalogs) {
        if (this.closing) return;
        const result = await searchEbookCatalog(catalog, target, selected).catch(() => {
          failed = true;
          return null;
        });
        if (result?.file && (!proof?.requireSpeech || await proof.verify(result.file))) {
          return { file: result.file, source: catalog.name };
        }
        needsReview ||= Boolean(result?.needsReview);
      }
    };
    if (manifest && fine && itemId) {
      const recording = manifest;
      const results = await findRecordingCompanions({
        db: this.db, user, original, query, manifest: recording, lookup, signal: this.shutdown.signal,
        verify: async candidate => {
          const proof = await this.queueAlignment(user, token, id, { ...candidate, original: recording, itemId });
          if (proof?.story) return { file: proof.story, anchors: proof.anchors };
        },
      });
      if (this.closing || await checkAttached()) return;
      const first = results[0];
      if (first) {
        if (fillingSet && !first.part) return;
        const audioRevision = recordingRevision(recording.session, recording.trackSizes);
        if (first.part) {
          const latest = await this.audioManifest(token, itemId);
          if (this.closing) return;
          if (!latest || recordingRevision(latest.session, latest.trackSizes) !== audioRevision) throw new Error('Recording changed');
          this.db.exec('BEGIN IMMEDIATE');
          try {
            saveVolumes(this.db, user, original, recording, results);
            this.db.exec('COMMIT');
          } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
          }
        } else {
          this.publish(user, token, id, first.source, first.file, first.anchors && {
            itemId, revision: first.file.revision, audioRevision, anchors: first.anchors,
          }, recording);
        }
        return;
      }
    } else {
      const release = await lookup(query, edition);
      if (this.closing || await checkAttached()) return;
      if (release) {
        this.publish(user, fine ? '' : token, id, release.source, release.file);
        return;
      }
    }
    this.finish(user, id, needsReview ? 'needs-review' : failed ? 'failed' : 'unavailable');
  }
}
