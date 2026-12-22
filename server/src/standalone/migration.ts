import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { startJournal } from './replay.js';
import { importPasswords } from './password-import.js';
import { hasRollout, importSessions } from './session-import.js';
import { Accounts } from './accounts.js';
import { LocalMedia } from './media.js';
import { ListenerData } from './library.js';
import type { Snapshot } from './import-source.js';
import { playbackChangedAt } from '../services/playback-progress.js';

type Step = 'check' | 'prepare' | 'cutover';
const valid = (n: number) => Number.isFinite(n) && n >= 0;

async function verifyMedia(root: string, source: Snapshot) {
  const scratch = new DatabaseSync(':memory:');
  try {
    const media = new LocalMedia(root, scratch);
    for (const book of source.books) {
      media.bindLegacyItem(book.path, book.id, book.tracks, book.metadata, book.chapters);
    }
    const result = await media.scan();
    if (result.errors.length)
      throw new Error('Resolve library scan issues before migration: ' + result.errors.join(', '));
    const items = await media.getLibraryItems('', 0);
    if (items.length !== source.books.length)
      throw new Error('Mount exactly the selected library. Unmapped books detected.');
    for (const book of source.books) {
      const session = await media.startPlayback('', book.id);
      if (Math.abs(book.duration - session.duration) > Math.max(1, book.tracks.length * 0.1)) {
        throw new Error('Duration mismatch for ' + book.id);
      }
      if (session.tracks.some((track, i) => track.sizeBytes !== book.tracks[i].size)) {
        throw new Error('File size mismatch for ' + book.id);
      }
    }
  } finally {
    scratch.close();
  }
}

export async function migrate(
  db: DatabaseSync,
  root: string,
  source: Snapshot,
  step: Step,
  allowRecovery = false,
  coverFor?: (id: string) => Promise<{ mime: string; bytes: Uint8Array } | undefined>,
  credentials?: { snapshot: DatabaseSync; sessionSecret: string },
) {
  if (!source.listeners.length || !source.books.length)
    throw new Error('Empty source inventory. Check access and the selected library.');
  const ids = new Set(source.listeners.map((l) => l.id));
  const books = new Set(source.books.map((b) => b.id));
  if (ids.size !== source.listeners.length || books.size !== source.books.length)
    throw new Error('Duplicate source identifier');
  if (db.prepare('SELECT mode FROM installation_mode WHERE id=1').get()?.mode !== 'migration') {
    throw new Error(
      'Start the transition release first. Already standalone installations cannot be imported again.',
    );
  }
  await verifyMedia(root, source);
  const accounts = new Accounts(db);
  const data = new ListenerData(db);
  const media = new LocalMedia(root, db);
  db.exec(`CREATE TABLE IF NOT EXISTS migration_source (
    id INTEGER PRIMARY KEY CHECK(id=1), url TEXT NOT NULL, library TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS migration_recordings (
    item TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
  )`);
  const missedArtwork: string[] = [];
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS staged_artwork (item TEXT PRIMARY KEY,mime TEXT,bytes BLOB); DELETE FROM staged_artwork',
  );
  if (coverFor && step === 'cutover') {
    const stage = db.prepare('INSERT INTO staged_artwork VALUES(?,?,?)');
    for (const book of source.books) {
      if (!book.hasCover) continue;
      const cover = await coverFor(book.id).catch(() => undefined);
      if (cover) stage.run(book.id, cover.mime, cover.bytes);
      else missedArtwork.push(book.id);
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT mode FROM installation_mode WHERE id=1').get()?.mode !== 'migration') {
      throw new Error('Another process already completed the migration.');
    }
    const prepared = db.prepare('SELECT * FROM migration_source WHERE id=1').get();
    if (prepared && (prepared.url !== source.url || prepared.library !== source.libraryId))
      throw new Error('Source installation or library changed.');
    if (!prepared && step === 'cutover')
      throw new Error('Run prepare and give listeners time to confirm their accounts first.');
    const known = new Map(
      db
        .prepare('SELECT item,fingerprint FROM migration_recordings')
        .all()
        .map((row) => [String(row.item), row.fingerprint]),
    );
    const remember = db.prepare('INSERT OR IGNORE INTO migration_recordings VALUES(?,?)');
    for (const { id, path, tracks } of source.books) {
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([path, tracks]))
        .digest('hex');
      if (known.has(id) && known.get(id) !== fingerprint)
        throw new Error('Recording changed since preparation: ' + id);
      remember.run(id, fingerprint);
      known.delete(id);
    }
    if (known.size)
      throw new Error('Prepared recording missing from final inventory: ' + known.keys().next().value);
    const jobs = db
      .prepare(
        `SELECT grab_job_id FROM saved_books WHERE grab_job_id IS NOT NULL AND
      json_extract(grab_job_json, '$.status') IN ('searching','downloading','processing')`,
      )
      .all();
    if (step === 'cutover' && jobs.length)
      throw new Error('Finish or dismiss pending acquisitions before cutover: ' + jobs.length);
    for (const { item } of db
      .prepare(
        `SELECT attached_item_id AS item FROM ebook_imports WHERE attached_item_id IS NOT NULL
      UNION SELECT grab_library_item_id FROM saved_books WHERE grab_library_item_id IS NOT NULL
      UNION SELECT item_id FROM pending_playback_changes`,
      )
      .all()) {
      if (!books.has(String(item))) throw new Error('Unmapped linked recording: ' + item);
    }
    for (const table of [
      'playback_changes',
      'pending_playback_changes',
      'reading_positions',
      'ebook_imports',
      'saved_books',
      'play_queue',
      'user_preferences',
      'saved_bookmark_actions',
      'dismissed_grabs',
      'play_queue_meta',
    ]) {
      for (const row of db.prepare('SELECT DISTINCT user_id FROM ' + table).all()) {
        if (!ids.has(String(row.user_id)))
          throw new Error('Unmapped listener in ' + table + ': ' + row.user_id);
      }
    }
    for (const account of accounts.list()) {
      if (!ids.has(account.id)) throw new Error('Account missing from source: ' + account.id);
    }
    for (const { id, username, disabled, restricted, allowExplicit } of source.listeners) {
      if (restricted && !disabled)
        throw new Error('Access restrictions need review before migration for ' + id);
      accounts.reserve(source.url, id, username, disabled, allowExplicit);
    }
    if (step === 'cutover' && hasRollout(db) && !credentials) {
      throw new Error('This installation has an active rollout. Supply the final read-only identity snapshot.');
    }
    const identity = step === 'cutover' ? credentials : undefined;
    const passwordsImported = identity ? importPasswords(db, identity.snapshot, source) : 0;
    const sessionsImported = identity ? importSessions(db, identity.snapshot, source, identity.sessionSecret) : 0;
    const listeners = accounts.list();
    const counts = source.listeners.map((l) => ({
      username: l.username,
      positions: l.positions.filter((p) => books.has(p.libraryItemId)).length,
      bookmarks: l.bookmarks.filter((b) => books.has(b.libraryItemId)).length,
      sessions: l.history.filter((h) => books.has(h.libraryItemId)).length,
    }));
    if (
      source.listeners.some((l) => !l.disabled && listeners.find((a) => a.id === l.id)?.status === 'disabled')
    ) {
      throw new Error(
        'A disabled account was reactivated at the source. Resolve this identity before switching.',
      );
    }
    const pending = listeners.filter((l) => l.status === 'pending').map((l) => l.username);
    if (step === 'cutover' && pending.length && !allowRecovery)
      throw new Error('Unconfirmed accounts: ' + pending.join(', '));
    if (step === 'cutover' && !listeners.some((l) => l.status === 'active'))
      throw new Error('Confirm at least one account before cutover.');
    db.prepare('INSERT OR IGNORE INTO migration_source VALUES(1,?,?)').run(source.url, source.libraryId);
    db.exec('SAVEPOINT import_data');
    const report = {
      step,
      counts,
      passwordsImported,
      sessionsImported,
      books: books.size,
      ebookOnly: source.ebookOnly ?? 0,
      listeners: listeners.length,
      pending,
      disabled: listeners.filter((l) => l.status === 'disabled').map((l) => l.username),
      positions: 0,
      bookmarks: 0,
      sessions: 0,
      outsideLibrary: 0,
      pendingAcquisitions: jobs.length,
      sourceCovers: source.books.filter((b) => b.hasCover).length,
      missedArtwork,
    };
    for (const book of source.books)
      media.bindLegacyItem(book.path, book.id, book.tracks, book.metadata, book.chapters);
    for (const { id, positions, bookmarks, history } of source.listeners) {
      for (const position of positions) {
        const { libraryItemId, currentTime, duration, progress, isFinished, lastUpdate } = position;
        if (!books.has(libraryItemId)) {
          report.outsideLibrary++;
          continue;
        }
        if (![currentTime, duration, progress, lastUpdate].every(valid) || typeof isFinished !== 'boolean') {
          throw new Error('Invalid position for ' + id + ' on ' + libraryItemId);
        }
        const changed = playbackChangedAt(db, id, libraryItemId, position);
        data.save(id, { libraryItemId, currentTime, duration, progress, isFinished, lastUpdate: changed });
        report.positions++;
      }
      for (const { libraryItemId, title, time, createdAt } of bookmarks) {
        if (!books.has(libraryItemId)) {
          report.outsideLibrary++;
          continue;
        }
        if (!valid(time) || !valid(createdAt) || typeof title !== 'string')
          throw new Error('Invalid bookmark on ' + libraryItemId);
        data.bookmark(id, { libraryItemId, title, time, createdAt });
        report.bookmarks++;
      }
      for (const event of history) {
        if (!books.has(event.libraryItemId)) {
          report.outsideLibrary++;
          continue;
        }
        if (!valid(event.startedAt) || !valid(event.timeListening))
          throw new Error('Invalid listening history for ' + id);
        data.record(id, event.libraryItemId, 'import:' + event.id, event.startedAt, event.timeListening);
        report.sessions++;
      }
    }
    if (step === 'cutover') {
      db.exec('INSERT INTO imported_artwork SELECT * FROM staged_artwork');
      startJournal(db);
      const changed = db
        .prepare("UPDATE installation_mode SET mode='standalone' WHERE mode='migration'")
        .run();
      if (!changed.changes) throw new Error('Already migrated');
      db.exec('COMMIT');
    } else {
      // Only persist the reservations while ABS is authoritative. A final fresh
      // snapshot will also capture removed bookmarks and late listening changes.
      if (step === 'prepare') db.exec('ROLLBACK TO import_data; RELEASE import_data; COMMIT');
      else db.exec('ROLLBACK');
    }
    return report;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
