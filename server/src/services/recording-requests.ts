import { grabMatchesEdition } from '@audiostream/shared';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, GrabJob, RecordingRequest, RecordingRequestDelivery, RecordingRequestInput, RecordingRequestRetry, SavedBook } from '@audiostream/shared';
import type { AbsClient, AbsRawItem } from '../clients/abs.js';
import type { SavedStore } from '../db/saved-store.js';
import { buildUnmatchedAbsCatalogBook } from './catalog.js';
import { extractPartInfo, normalizeKey } from './grouping.js';
import type { GrabOrchestrator } from './orchestrator.js';
import type { PushbulletAlerts } from './pushbullet.js';

function metadataKey(input: RecordingRequestInput): string {
  return JSON.stringify([input.title, input.author, input.performance].map((value) =>
    normalizeKey(value.replace(/['’]/g, ''))
  ));
}

function matchesMetadata(request: RecordingRequestInput, book: CatalogBook, edition = book.defaultEdition): boolean {
  const title = normalizeKey(request.title);
  if (!title || ![book.title, [book.title, book.subtitle].filter(Boolean).join(' ')].some((name) =>
    normalizeKey(name) === title)) return false;
  if (request.author && ![...book.authors, book.authors.join(', ')].some((author) =>
    normalizeKey(author) === normalizeKey(request.author))) return false;
  const performance = normalizeKey(request.performance);
  if (!performance) return true;
  if (performance === 'graphicaudio') return edition.isGraphicAudio || normalizeKey(edition.publisher ?? '') === performance;
  return [...edition.narrators, edition.narrators.join(', ')].some((narrator) => normalizeKey(narrator) === performance);
}

function findLibraryMatch(
  request: RecordingRequest,
  library: Map<string, CatalogBook>,
  asins: string[],
  readyItemId?: string | null,
): string | undefined {
  if (readyItemId && library.has(readyItemId)) return readyItemId;
  if (asins.length > 1) return undefined;
  const completeBooks = [...library.values()].filter(({ title }) => !extractPartInfo(title));
  const candidates = asins.length
    ? completeBooks.filter(({ defaultEdition }) => defaultEdition.asins.some((asin) => asin.toUpperCase() === asins[0]))
    : completeBooks.filter((book) => matchesMetadata(request, book));
  if (candidates.length === 1) return candidates[0].libraryItemId ?? undefined;
}

interface RecordingRequestRow extends RecordingRequestInput {
  id: string;
  delivery_status: RecordingRequestDelivery;
  recording_key: string;
}

function formatRequest({ delivery_status, recording_key: _key, ...row }: RecordingRequestRow): RecordingRequest {
  return { ...row, deliveryStatus: delivery_status };
}

const selectRequests = 'SELECT id, query, title, author, performance, delivery_status, recording_key FROM recording_requests';

function missingBook(id: string, input: RecordingRequestInput): CatalogBook {
  const edition = {
    asins: [],
    primaryAsin: '',
    title: input.title,
    narrators: [],
    isGraphicAudio: false,
    isUnabridged: false,
    isUsaRegion: false,
    releaseDate: null,
    minutes: null,
    partCount: 1,
    coverUrl: null,
    libraryItemId: null,
  };
  return {
    id: `request::${id}`,
    title: input.title,
    subtitle: null,
    authors: input.author ? [input.author] : [],
    series: [],
    summary: null,
    coverUrl: null,
    inLibrary: false,
    libraryItemId: null,
    defaultEdition: edition,
    editions: [edition],
  };
}

export type RecordingRequestCatalogSearch = (title: string, token: string) => Promise<CatalogBook[]>;

export class RecordingRequests {
  private readonly retries = new Map<string, Promise<RecordingRequestRetry | null>>();
  private readonly watchedRetries = new Set<string>();
  private readonly deliveries = new Map<string, Promise<RecordingRequest | null>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly alerts: PushbulletAlerts,
    private readonly saved: SavedStore,
    private readonly abs: Pick<AbsClient, 'getLibraryItems'>,
    private readonly canAcquire: () => boolean,
  ) {}

  async drain(): Promise<void> {
    await Promise.allSettled(this.deliveries.values());
  }

  list(): RecordingRequest[] {
    const rows = this.db.prepare(`${selectRequests} WHERE NOT EXISTS (SELECT 1 FROM recording_request_resolutions WHERE request_id = id) ORDER BY created_at DESC, id`).all() as unknown as RecordingRequestRow[];
    return rows.map(formatRequest);
  }

  private getRow(id: string): RecordingRequestRow | undefined {
    return this.db.prepare(`${selectRequests} WHERE id = ?`).get(id) as unknown as RecordingRequestRow | undefined;
  }

  private get(id: string): RecordingRequest | null {
    const row = this.getRow(id);
    return row ? formatRequest(row) : null;
  }

  private asins(row: RecordingRequestRow): string[] {
    return row.recording_key.startsWith('asins:') ? JSON.parse(row.recording_key.slice(6)) as string[] : [];
  }

  private async libraryItems(token: string): Promise<AbsRawItem[]> {
    const items = await this.abs.getLibraryItems?.(token).catch(() => []) ?? [];
    return items.filter((item) => (item.media?.duration ?? 0) > 0);
  }

  async link(id: string, itemId: string, token: string): Promise<'resolved' | 'missing-request' | 'missing-item'> {
    if (!this.get(id) || this.resolution(id)) return 'missing-request';
    const items = await this.libraryItems(token);
    if (!items.some((item) => item.id === itemId)) return 'missing-item';
    return this.resolve(id, itemId) ? 'resolved' : 'missing-request';
  }

  dismiss(id: string): boolean {
    return this.resolve(id, null);
  }

  async searchLibrary(query: string, token: string): Promise<CatalogBook[]> {
    const key = normalizeKey(query);
    if (!key) return [];
    const books = await this.libraryBooks(token);
    return [...books.values()].filter((book) =>
      normalizeKey([book.title, book.subtitle, ...book.authors].filter(Boolean).join(' ')).includes(key)
    ).slice(0, 30);
  }

  retry(id: string, token: string, search: RecordingRequestCatalogSearch, orchestrator: GrabOrchestrator): Promise<RecordingRequestRetry | null> {
    const active = this.retries.get(id);
    if (active) return active;
    const retry = this.retryOpenRequest(id, token, search, orchestrator).finally(() => this.retries.delete(id));
    this.retries.set(id, retry);
    return retry;
  }

  private async retryOpenRequest(
    id: string,
    token: string,
    search: RecordingRequestCatalogSearch,
    orchestrator: GrabOrchestrator,
  ): Promise<RecordingRequestRetry | null> {
    const row = this.getRow(id);
    if (!row || this.resolution(id)) return null;
    const request = formatRequest(row);
    const asins = this.asins(row);
    const library = await this.libraryBooks(token);
    if (this.resolution(id)) return null;
    const item = findLibraryMatch(request, library, asins, this.retryTarget(id));
    if (item) {
      this.resolve(id, item);
      return 'fulfilled';
    }

    if (this.watchedRetries.has(id)) return 'acquiring';
    const local = this.db.prepare(`
      SELECT sb.grab_job_json FROM saved_books sb
      JOIN saved_recording_requests sr ON sr.user_id = sb.user_id AND sr.book_id = sb.book_id
      WHERE sr.request_id = ? AND sb.grab_job_id LIKE 'grab-personal-%' AND sb.grab_job_json IS NOT NULL
      LIMIT 1
    `).get(id);
    let job: GrabJob | null;
    if (typeof local?.grab_job_json === 'string') {
      const previous = JSON.parse(local.grab_job_json) as GrabJob;
      job = await orchestrator.retryPersonalGrab(previous, {
        absToken: token,
        onStart: (started) => {
          for (const { userId, item } of this.saved.listByJobId(started.id)) this.saved.updateGrab(userId, item.book, started);
        },
      });
      if (!job) return 'open';
    } else {
      const catalog = await search(request.title, token);
      if (this.resolution(id)) return null;
      const candidates = catalog.flatMap((book) => (book.editions.length ? book.editions : [book.defaultEdition])
        .filter((edition) => matchesMetadata(request, book, edition)));
      if (!asins.length && candidates.length !== 1) return 'open';
      const chosen = asins.length ? asins : candidates[0].asins.map((asin) => asin.trim().toUpperCase());
      if (!this.canAcquire() || !chosen.length || !chosen.every((asin) => /^[A-Z0-9]{10}$/.test(asin))) return 'open';

      job = await orchestrator.startGrab(request.title, chosen, {
        absToken: token,
        authors: request.author ? [request.author] : [],
      });
    }
    if (this.resolution(id)) return null;
    if (job.status === 'ready' && job.libraryItemId) {
      this.recordRetryTarget(id, job.libraryItemId);
      if (library.has(job.libraryItemId)) {
        this.resolve(id, job.libraryItemId);
        return 'fulfilled';
      }
      return 'open';
    }
    if (job.status === 'failed') return 'open';
    this.watchedRetries.add(id);
    let unsubscribe: (() => void) | undefined;
    unsubscribe = orchestrator.subscribe(job.id, (updated) => {
      if (updated.status === 'ready' && updated.libraryItemId) this.recordRetryTarget(id, updated.libraryItemId);
      if (updated.status === 'ready' || updated.status === 'failed') {
        this.watchedRetries.delete(id);
        unsubscribe?.();
      }
    });
    if (!this.watchedRetries.has(id)) unsubscribe();
    return 'acquiring';
  }

  private retryTarget(id: string): string | undefined {
    const target = this.db.prepare(
      'SELECT library_item_id FROM recording_request_retry_targets WHERE request_id = ?'
    ).get(id);
    return typeof target?.library_item_id === 'string' ? target.library_item_id : undefined;
  }

  private recordRetryTarget(id: string, libraryItemId: string): void {
    if (this.resolution(id)) return;
    this.db.prepare(
      `INSERT INTO recording_request_retry_targets (request_id, library_item_id) VALUES (?, ?)
       ON CONFLICT(request_id) DO UPDATE SET library_item_id = excluded.library_item_id`
    ).run(id, libraryItemId);
  }

  private resolution(id: string): { library_item_id: string | null } | undefined {
    return this.db.prepare(
      'SELECT library_item_id FROM recording_request_resolutions WHERE request_id = ?'
    ).get(id) as { library_item_id: string | null } | undefined;
  }

  private resolve(id: string, libraryItemId: string | null): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(
        `INSERT OR IGNORE INTO recording_request_resolutions (request_id, library_item_id)
         SELECT id, ? FROM recording_requests WHERE id = ?`
      ).run(libraryItemId, id);
      if (result.changes) {
        // Resolved entries remain visible in Saved. Only open entries deduplicate new requests.
        this.db.prepare('UPDATE recording_requests SET recording_key = ? WHERE id = ?').run(`resolved:${id}`, id);
        this.db.prepare('DELETE FROM recording_request_retry_targets WHERE request_id = ?').run(id);
      }
      this.db.exec('COMMIT');
      return Boolean(result.changes);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async refreshSaved(userId: string, token: string, orchestrator: GrabOrchestrator): Promise<SavedBook[]> {
    const items = this.saved.list(userId);
    await orchestrator.reconcileSavedItems(
      items.filter(({ recordingRequest, unstartedGrab }) => !recordingRequest ||
        unstartedGrab?.source?.provider === 'audiobookdb' || !this.resolution(recordingRequest.id)),
      (book, job) => this.saved.updateGrab(userId, book, job),
      token,
    );
    const saved = this.saved.list(userId);
    if (!saved.some(({ recordingRequest }) => recordingRequest)) return saved;
    const hasLiveRequest = saved.some(({ recordingRequest }) => {
      if (!recordingRequest) return false;
      return this.resolution(recordingRequest.id)?.library_item_id !== null;
    });
    const library = hasLiveRequest ? await this.libraryBooks(token) : new Map<string, CatalogBook>();
    // Read again after the library request in case a request was linked or dismissed.
    return this.projectSaved(this.saved.list(userId), library);
  }

  private async libraryBooks(token: string): Promise<Map<string, CatalogBook>> {
    return new Map((await this.libraryItems(token)).map((item) => [item.id, buildUnmatchedAbsCatalogBook(item)]));
  }

  private projectSaved(items: SavedBook[], library: Map<string, CatalogBook>): SavedBook[] {
    return items.map((item) => {
      if (!item.recordingRequest) return item;
      const { id } = item.recordingRequest;
      const row = this.getRow(id)!;
      const request = formatRequest(row);
      let resolution = this.resolution(id);
      if (item.unstartedGrab?.source?.provider === 'audiobookdb' &&
          item.unstartedGrab.status === 'ready' && item.unstartedGrab.libraryItemId) {
        if (!resolution) this.resolve(id, item.unstartedGrab.libraryItemId);
        return { ...item, recordingRequest: { ...item.recordingRequest, status: 'fulfilled' } };
      }
      if (!resolution && item.unstartedGrab?.source?.provider === 'audiobookdb' &&
          item.unstartedGrab.status !== 'failed') {
        return { ...item, recordingRequest: { ...item.recordingRequest, status: 'open' } };
      }
      if (!resolution) {
        const readyGrabItemId = item.unstartedGrab?.status === 'ready' ? item.unstartedGrab.libraryItemId : null;
        const match = findLibraryMatch(request, library, this.asins(row), this.retryTarget(id) ?? readyGrabItemId);
        if (match) {
          this.resolve(id, match);
          resolution = this.resolution(id);
        }
      }
      if (!resolution) {
        return {
          ...item,
          ...(item.unstartedGrab?.status === 'ready' ? { book: { ...missingBook(id, request), id: item.id }, unstartedGrab: null } : {}),
          recordingRequest: { ...item.recordingRequest, status: 'open' },
        };
      }
      const libraryItem = resolution.library_item_id ? library.get(resolution.library_item_id) : undefined;
      return {
        ...item,
        book: { ...(libraryItem ?? missingBook(id, request)), id: item.id },
        unstartedGrab: null,
        recordingRequest: {
          ...item.recordingRequest,
          status: libraryItem ? 'fulfilled' : resolution.library_item_id ? 'unavailable' : 'closed',
        },
      };
    });
  }

  async create(userId: string, input: RecordingRequestInput): Promise<{ request: RecordingRequest; item: SavedBook }> {
    this.db.exec('BEGIN IMMEDIATE');
    let request: RecordingRequest;
    let bookId: string;
    try {
      const now = Date.now();
      const key = metadataKey(input);
      const matches = this.db.prepare(
        `${selectRequests} WHERE metadata_key = ? AND recording_key != ?
          AND NOT EXISTS (SELECT 1 FROM recording_request_resolutions WHERE request_id = id) LIMIT 2`
      ).all(key, key) as unknown as RecordingRequestRow[];
      request = matches.length === 1 ? formatRequest(matches[0]) : this.ensureRequest(input, key, now);
      const previous = this.db.prepare(
        'SELECT book_id FROM saved_recording_requests WHERE user_id = ? AND request_id = ? LIMIT 1'
      ).get(userId, request.id);
      const book = missingBook(request.id, input);
      bookId = previous ? String(previous.book_id) : book.id;
      if (!previous) this.savePlaceholder(userId, book, request.id, now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const delivered = request.deliveryStatus === 'pending' ? await this.deliver(request.id) : request;
    return {
      request: { ...input, id: request.id, deliveryStatus: delivered?.deliveryStatus ?? 'pending' },
      item: this.saved.get(userId, bookId)!,
    };
  }

  startGrab(userId: string, book: CatalogBook, job: GrabJob): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.saved.get(userId, book.id);
      if (current?.recordingRequest && (current.unstartedGrab?.id !== job.id || this.resolution(current.recordingRequest.id))) {
        const previous = this.get(current.recordingRequest.id);
        if (previous) {
          const placeholder = missingBook(previous.id, previous);
          this.savePlaceholder(userId, placeholder, previous.id, Date.now());
        }
        this.db.prepare('DELETE FROM saved_recording_requests WHERE user_id = ? AND book_id = ?').run(userId, current.id);
      }
      this.saved.startGrab(userId, book, job);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async captureFailure(job: GrabJob): Promise<GrabJob> {
    this.db.exec('BEGIN IMMEDIATE');
    let request: RecordingRequest | null = null;
    try {
      const entries = this.saved.listByJobId(job.id).filter(({ item }) =>
        !item.recordingRequest || !this.resolution(item.recordingRequest.id));
      const book = entries.find(({ item }) => item.book.authors.length)?.item.book ?? entries[0]?.item.book;
      if (book) {
        const edition = book.editions.find((entry) => grabMatchesEdition(job, entry));
        const performance = edition?.isGraphicAudio ? 'GraphicAudio' : (edition?.narrators.join(', ') ?? '');
        const input = { query: '', title: book.title, author: book.authors.join(', '), performance };
        const key = job.source ? `job:${job.id}` : `asins:${JSON.stringify(job.asins.map((asin) => asin.toUpperCase()))}`;
        const existing = this.db.prepare(`${selectRequests} WHERE recording_key = ?`).get(key) as unknown as RecordingRequestRow | undefined;
        if (!existing && input.performance && input.author) {
          // An explicit title request can be resolved to this recording when its
          // author and requested performance agree with the selected edition.
          this.db.prepare(
            'UPDATE recording_requests SET recording_key = ? WHERE recording_key = ?'
          ).run(key, metadataKey(input));
        }
        request = existing ? formatRequest(existing) : this.ensureRequest(input, key, Date.now());
        for (const { userId, item } of entries) {
          this.saved.updateGrab(userId, item.book, job);
          this.linkSaved(userId, item.id, request.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    if (!request) return job;
    const delivered = request.deliveryStatus === 'pending' ? await this.deliver(request.id) : request;
    const detail = delivered?.deliveryStatus === 'delivered'
      ? 'Saved. The admin has been notified.'
      : 'Saved for admin attention.';
    return { ...job, message: [job.message, detail].filter(Boolean).join(' ') };
  }

  private ensureRequest(input: RecordingRequestInput, key: string, now: number): RecordingRequest {
    const row = this.db.prepare(
      `INSERT INTO recording_requests (id, recording_key, metadata_key, query, title, author, performance, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(recording_key) DO UPDATE SET recording_key = excluded.recording_key
       RETURNING id, query, title, author, performance, delivery_status, recording_key`
    ).get(randomUUID(), key, input.author && input.performance ? metadataKey(input) : null, input.query, input.title, input.author, input.performance, now) as unknown as RecordingRequestRow;
    return formatRequest(row);
  }

  private savePlaceholder(userId: string, book: CatalogBook, requestId: string, now: number): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO saved_books (user_id, book_id, book_json, saved_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(userId, book.id, JSON.stringify(book), now, now);
    this.linkSaved(userId, book.id, requestId);
  }

  private linkSaved(userId: string, bookId: string, requestId: string): void {
    this.db.prepare(
      `INSERT INTO saved_recording_requests (user_id, book_id, request_id)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET request_id = excluded.request_id`
    ).run(userId, bookId, requestId);
  }

  deliver(id: string): Promise<RecordingRequest | null> {
    const active = this.deliveries.get(id);
    if (active) return active;
    const delivery = this.send(id).finally(() => this.deliveries.delete(id));
    this.deliveries.set(id, delivery);
    return delivery;
  }

  private async send(id: string): Promise<RecordingRequest | null> {
    const request = this.get(id);
    if (!request || this.resolution(id)) return null;
    if (request.deliveryStatus === 'delivered') return request;
    const { title, author, performance, query } = request;
    const body = [
      title,
      author && `Author: ${author}`,
      performance && `Performance: ${performance}`,
      query && `Search: ${query}`,
    ].filter(Boolean).join('\n');
    let status: RecordingRequestDelivery = 'unavailable';
    if (this.alerts.enabled) {
      const delivered = await this.alerts.send(`AudioStream recording request: ${title}`, body, `recording-request:${id}`);
      status = delivered ? 'delivered' : 'failed';
    }
    this.db.prepare(
      "UPDATE recording_requests SET delivery_status = ? WHERE id = ? AND delivery_status != 'delivered'"
    ).run(status, id);
    return this.get(id);
  }
}
