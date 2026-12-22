import type { DatabaseSync } from 'node:sqlite';
import { applyReadyGrabToBook, type CatalogBook, type EbookChapter, type EbookImport, type Edition, type OwnerEbookImport } from '@audiostream/shared';
import { isValidCatalogBook } from '../lib/validation.js';
import type { ListenerLibrary } from '../clients/abs.js';
import { publicEbookDelivery } from './anna-delivery.js';
import { readResponse, validateEbook, type EbookFile } from './ebook-files.js';
import { searchEbookCatalog, type EbookCatalog } from './ebook-sources.js';
import type { PushbulletAlerts } from './pushbullet.js';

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
    ...(revision && source && format ? { asset: { revision, source, format } } : {}),
  };
}

const selection = `SELECT ebook_imports.*, ebook_assets.format FROM ebook_imports
                   LEFT JOIN ebook_assets USING (revision)`;

const failureReasons: Record<OwnerEbookImport['status'], string> = {
  failed: 'The ebook search or download failed.',
  unavailable: 'No matching ebook was found.',
  'needs-review': 'The ebook edition needs review.',
};

export class EbookImports {
  private readonly running = new Map<string, Promise<void>>();
  private readonly manual = new Set<string>();
  private closing = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly abs: ListenerLibrary,
    private readonly catalogs: EbookCatalog[],
    private readonly indexers?: Pick<import('./ebook-indexers.js').EbookIndexers, 'find' | 'close'>,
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
    this.publish(user, id, 'Manual import', file);
    return file.format;
  }

  list(user: string, token: string, visible?: ReadonlySet<string>,
    matchedAudioRevision?: (itemId: string, ebookRevision: string) => string | undefined): EbookImport[] {
    const rows = this.db.prepare(`${selection} WHERE user_id = ? ORDER BY updated_at DESC`).all(user) as unknown as ImportRow[];
    return rows.filter(row => !visible || (row.attached_item_id && visible.has(row.attached_item_id))).map((row) => {
      const item = toImport(row);
      // The progress route resolves the attached recording, which can differ
      // from the catalog default when several narrations exist.
      if (row.attached_item_id && item.status === 'ready' && item.asset?.format === 'epub') {
        const audioRevision = matchedAudioRevision?.(row.attached_item_id, item.asset.revision);
        if (audioRevision) item.readAlong = { itemId: row.attached_item_id, audioRevision };
      }
      if (row.status === 'searching') this.run(user, token, item.book.id, !!visible);
      return item;
    });
  }

  // Pair an actual new acquisition, including native clients that cannot
  // submit an ebook request. Never use a library scan or a saved item as a trigger.
  pairNewRecording(user: string, token: string, book: CatalogBook, asin: string) {
    if (!isValidCatalogBook(book) || book.id.length > 600 || book.title.length > 600 ||
        !Array.isArray(book.series) || book.authors.some(author => typeof author !== 'string') ||
        book.inLibrary !== false || book.libraryItemId || book.defaultEdition.libraryItemId ||
        book.editions.some(edition => edition?.libraryItemId) || this.row(user, book.id)) return;
    const edition = book.editions.find(e => e?.primaryAsin === asin) ??
      (book.defaultEdition.primaryAsin === asin ? book.defaultEdition : undefined);
    if (edition && Array.isArray(edition.asins) && edition.asins[0] === asin &&
        (edition.language == null || typeof edition.language === 'string')) {
      this.start(user, token, book, edition);
    }
  }

  start(user: string, token: string, book: CatalogBook, edition: Edition, localOnly = false): EbookImport {
    this.db.prepare(`
      INSERT INTO ebook_imports (user_id, book_id, book_json, edition_json, status, updated_at, attached_item_id)
      VALUES (?, ?, ?, ?, 'searching', ?, ?)
      ON CONFLICT(user_id, book_id) DO UPDATE SET
        edition_json = excluded.edition_json, book_json = excluded.book_json,
        status = 'searching', updated_at = MAX(ebook_imports.updated_at + 1, excluded.updated_at),
        attached_item_id = COALESCE(excluded.attached_item_id, CASE WHEN edition_json = excluded.edition_json THEN attached_item_id END)
      WHERE status NOT IN ('ready', 'searching')
    `).run(user, book.id, JSON.stringify(book), JSON.stringify(edition), Date.now(), edition.libraryItemId || null);
    this.run(user, token, book.id, localOnly);
    return toImport(this.row(user, book.id)!);
  }

  retry(user: string, token: string, id: string, localOnly = false): EbookImport | null {
    const row = this.row(user, id);
    if (!row) return null;
    return this.start(user, token, JSON.parse(row.book_json), JSON.parse(row.edition_json), localOnly);
  }

  attached(user: string, token: string, bookId: string, asin: string, itemId: string) {
    if (this.closing) return;
    const row = this.row(user, bookId);
    if (!row || row.attached_item_id === itemId) return;
    const edition = JSON.parse(row.edition_json) as Edition;
    if (edition.primaryAsin !== asin) return;
    this.db.prepare(`UPDATE ebook_imports SET attached_item_id = ?, updated_at = MAX(updated_at + 1, ?)
                    WHERE user_id = ? AND book_id = ?`).run(itemId, Date.now(), user, bookId);
    if (row.status !== 'ready') this.run(user, token, bookId, row.status !== 'searching');
  }

  asset(user: string, id: string, revision?: string) {
    return this.db.prepare(`
      SELECT format, bytes, chapters_json FROM ebook_imports JOIN ebook_assets USING (revision)
      WHERE user_id = ? AND book_id = ? AND status = 'ready' AND (? IS NULL OR revision = ?)
    `).get(user, id, revision ?? null, revision ?? null) as { format: 'epub' | 'pdf'; bytes: Uint8Array; chapters_json: string } | undefined;
  }

  chapters(user: string, id: string, revision?: string): EbookChapter[] | undefined {
    const row = this.db.prepare(`
      SELECT chapters_json FROM ebook_imports JOIN ebook_assets USING (revision)
      WHERE user_id = ? AND book_id = ? AND status = 'ready' AND (? IS NULL OR revision = ?) AND format = 'epub'
    `).get(user, id, revision ?? null, revision ?? null) as { chapters_json: string } | undefined;
    return row && JSON.parse(row.chapters_json);
  }

  async close() {
    this.closing = true;
    this.indexers?.close();
    await Promise.allSettled(this.running.values());
  }

  private run(user: string, token: string, id: string, attachmentOnly = false) {
    if (this.closing) return;
    const key = JSON.stringify([user, id]);
    if (this.running.has(key)) return;
    const row = this.row(user, id);
    if (!row || row.status === 'ready') return;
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

  private publish(user: string, id: string, source: string, file: EbookFile) {
    if (this.closing) return;
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT OR IGNORE INTO ebook_assets (revision, format, bytes, chapters_json) VALUES (?, ?, ?, ?)`)
        .run(file.revision, file.format, file.bytes, JSON.stringify(file.chapters));
      this.db.prepare(`UPDATE ebook_imports SET status = 'ready', revision = ?, source = ?, updated_at = ?
                      WHERE user_id = ? AND book_id = ?`)
        .run(file.revision, source, Date.now(), user, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private async acquire(user: string, token: string, id: string, row: ImportRow, attachmentOnly: boolean) {
    const book = JSON.parse(row.book_json) as CatalogBook;
    const edition = JSON.parse(row.edition_json) as Edition;
    const lookedUp = attachmentOnly || row.attached_item_id ? null :
      await this.abs.findItemByAsinOrTitle(token, edition.primaryAsin, book.title, [], false, AbortSignal.timeout(5000)).catch(() => null);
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
      while (!this.closing) {
        const item = currentAttachment();
        if (!item || checked.has(item)) return false;
        checked.add(item);
        try {
          const response = await this.abs.fetchAttachedEbook(token, item, book.title);
          if (!response) continue;
          const file = await validateEbook(await readResponse(response));
          if (this.closing || currentAttachment() !== item) continue;
          this.publish(user, id, this.abs.local ? 'Local library' : 'Audiobookshelf', file);
          return true;
        } catch {
          failed = true;
        }
      }
      return false;
    };
    if (await checkAttached()) return;
    if (attachmentOnly) {
      if (row.status === 'searching') this.finish(user, id, 'unavailable');
      return;
    }

    const release = await this.indexers?.find(book, edition).catch(() => {
      failed = true;
      return undefined;
    });
    if (this.closing || await checkAttached()) return;
    if (release) {
      this.publish(user, id, release.source, release.file);
      return;
    }
    let needsReview = false;
    for (const catalog of this.catalogs) {
      if (this.closing) return;
      const result = await searchEbookCatalog(catalog, book, edition).catch(() => {
        failed = true;
        return null;
      });
      if (await checkAttached()) return;
      if (result?.file) {
        this.publish(user, id, catalog.name, result.file);
        return;
      }
      needsReview ||= Boolean(result?.needsReview);
    }
    if (await checkAttached()) return;
    this.finish(user, id, needsReview ? 'needs-review' : failed ? 'failed' : 'unavailable');
  }
}
