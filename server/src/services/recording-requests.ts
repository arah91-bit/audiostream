import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CatalogBook, GrabJob, RecordingRequest, RecordingRequestDelivery, RecordingRequestInput, SavedBook } from '@audiostream/shared';
import type { SavedStore } from '../db/saved-store.js';
import { normalizeKey } from './grouping.js';
import type { PushbulletAlerts } from './pushbullet.js';

function metadataKey(input: RecordingRequestInput): string {
  return JSON.stringify([input.title, input.author, input.performance].map((value) =>
    normalizeKey(value.replace(/['’]/g, ''))
  ));
}

interface RecordingRequestRow extends RecordingRequestInput {
  id: string;
  delivery_status: RecordingRequestDelivery;
}

function formatRequest({ delivery_status, ...row }: RecordingRequestRow): RecordingRequest {
  return { ...row, deliveryStatus: delivery_status };
}

const selectRequests = 'SELECT id, query, title, author, performance, delivery_status FROM recording_requests';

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

export class RecordingRequests {
  private readonly deliveries = new Map<string, Promise<RecordingRequest | null>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly alerts: PushbulletAlerts,
    private readonly saved: SavedStore,
  ) {}

  async drain(): Promise<void> {
    await Promise.allSettled(this.deliveries.values());
  }

  list(): RecordingRequest[] {
    const rows = this.db.prepare(`${selectRequests} ORDER BY created_at DESC, id`).all() as unknown as RecordingRequestRow[];
    return rows.map(formatRequest);
  }

  private get(id: string): RecordingRequest | null {
    const row = this.db.prepare(`${selectRequests} WHERE id = ?`).get(id) as unknown as RecordingRequestRow | undefined;
    return row ? formatRequest(row) : null;
  }

  async create(userId: string, input: RecordingRequestInput): Promise<{ request: RecordingRequest; item: SavedBook }> {
    this.db.exec('BEGIN IMMEDIATE');
    let request: RecordingRequest;
    let bookId: string;
    try {
      const now = Date.now();
      const key = metadataKey(input);
      const matches = this.db.prepare(
        `${selectRequests} WHERE metadata_key = ? AND recording_key != ? LIMIT 2`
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
      if (current?.recordingRequest && current.unstartedGrab?.id !== job.id) {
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
      const entries = this.saved.listByJobId(job.id);
      const book = entries.find(({ item }) => item.book.authors.length)?.item.book ?? entries[0]?.item.book;
      if (book) {
        const edition = book.editions.find(({ primaryAsin }) => primaryAsin.toUpperCase() === job.asins[0]?.toUpperCase());
        const performance = edition?.isGraphicAudio ? 'GraphicAudio' : (edition?.narrators.join(', ') ?? '');
        const input = { query: '', title: book.title, author: book.authors.join(', '), performance };
        const key = `asins:${JSON.stringify(job.asins.map((asin) => asin.toUpperCase()))}`;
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
       RETURNING id, query, title, author, performance, delivery_status`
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
    if (!request || request.deliveryStatus === 'delivered') return request;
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
