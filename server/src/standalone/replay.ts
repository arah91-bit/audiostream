import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { hasLegacyStandaloneEvents, ListenerData } from './library.js';

// The compact journal keeps one dirty key per changed place. The authoritative
// value lives in its normal table. Deletions need their own timestamp.
export function startJournal(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS changed_audio (
      listener TEXT, item TEXT, PRIMARY KEY(listener,item)
    );
    CREATE TABLE IF NOT EXISTS changed_reading (
      listener TEXT, book TEXT, revision TEXT, PRIMARY KEY(listener,book,revision)
    );
    CREATE TABLE IF NOT EXISTS changed_bookmarks (
      listener TEXT, item TEXT, seconds REAL, changed INTEGER NOT NULL, PRIMARY KEY(listener,item,seconds)
    );
    CREATE TRIGGER IF NOT EXISTS bookmark_created AFTER INSERT ON audio_bookmarks BEGIN
      INSERT OR REPLACE INTO changed_bookmarks VALUES(NEW.listener, NEW.item, NEW.seconds,
        json_extract(NEW.data,'$.createdAt'));
    END;
    CREATE TRIGGER IF NOT EXISTS bookmark_removed AFTER DELETE ON audio_bookmarks BEGIN
      INSERT OR REPLACE INTO changed_bookmarks VALUES(OLD.listener, OLD.item, OLD.seconds,
        CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
  `);
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS journal_audio_${event} AFTER ${event} ON listening_positions BEGIN
        INSERT INTO changed_audio VALUES(NEW.listener,NEW.item) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS journal_reading_${event} AFTER ${event} ON reading_positions BEGIN
        INSERT INTO changed_reading VALUES(NEW.user_id,NEW.book_id,NEW.revision) ON CONFLICT DO NOTHING;
      END;
    `);
  }
}

function source(db: DatabaseSync) {
  const row = db
    .prepare(
      `SELECT url,library FROM migration_source
    JOIN installation_mode USING(id) WHERE mode='standalone'`,
    )
    .get();
  if (!row) throw new Error('Replay requires two completed migrations.');
  return row;
}

/** Replay only on a second standalone cutover, before reopening listener access.
 * Never write to ABS or replace credentials or account state from a backup. */
export function replay(db: DatabaseSync, saved: DatabaseSync) {
  const target = source(db);
  const original = source(saved);
  if (target.url !== original.url || target.library !== original.library)
    throw new Error('Different source library');
  const data = new ListenerData(db);
  const accounts = new Map(
    db
      .prepare('SELECT id,name_key FROM listener_accounts WHERE source=?')
      .all(target.url)
      .map((row) => [row.id, row.name_key]),
  );
  const media = new Map(
    db
      .prepare('SELECT item,fingerprint FROM migration_recordings')
      .all()
      .map((row) => [row.item, row.fingerprint]),
  );
  const priorAccounts = new Map(
    saved
      .prepare('SELECT id,name_key FROM listener_accounts WHERE source=?')
      .all(original.url)
      .map((row) => [row.id, row.name_key]),
  );
  const priorMedia = new Map(
    saved
      .prepare('SELECT item,fingerprint FROM migration_recordings')
      .all()
      .map((row) => [row.item, row.fingerprint]),
  );
  function check(listener: SQLOutputValue, item?: SQLOutputValue) {
    if (!accounts.has(listener) || accounts.get(listener) !== priorAccounts.get(listener))
      throw new Error('Unmatched listener ' + listener);
    if (item !== undefined && (!media.has(item) || media.get(item) !== priorMedia.get(item))) {
      throw new Error('Unmatched recording ' + item);
    }
  }
  const report = { audio: 0, reading: 0, bookmarks: 0, listened: 0, read: 0 };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of saved
      .prepare('SELECT * FROM changed_audio JOIN listening_positions USING(listener,item)')
      .iterate()) {
      check(row.listener, row.item);
      const position = JSON.parse(String(row.data));
      if (position.libraryItemId !== row.item) throw new Error('Mismatched audio journal');
      if (data.save(String(row.listener), position)) report.audio++;
    }
    for (const row of saved
      .prepare(
        `SELECT * FROM changed_reading c JOIN reading_positions p
      ON p.user_id=c.listener AND p.book_id=c.book AND p.revision=c.revision`,
      )
      .iterate()) {
      check(row.listener);
      if (
        !db
          .prepare('SELECT 1 FROM ebook_imports WHERE user_id=? AND book_id=? AND revision=?')
          .get(row.listener, row.book, row.revision)
      )
        throw new Error('Unmatched ebook revision ' + row.revision);
      report.reading += Number(
        db
          .prepare(
            `INSERT INTO reading_positions VALUES (?,?,?,?,?)
        ON CONFLICT DO UPDATE SET changed_at=excluded.changed_at,point_json=excluded.point_json
        WHERE excluded.changed_at > reading_positions.changed_at`,
          )
          .run(row.listener, row.book, row.revision, row.changed_at, row.point_json).changes,
      );
    }
    for (const row of saved
      .prepare('SELECT * FROM changed_bookmarks LEFT JOIN audio_bookmarks USING(listener,item,seconds)')
      .iterate()) {
      check(row.listener, row.item);
      const keys = [row.listener, row.item, row.seconds];
      const latest = db
        .prepare(
          `SELECT max(t) AS stamp FROM (
        SELECT changed AS t FROM changed_bookmarks WHERE listener=? AND item=? AND seconds=?
        UNION ALL SELECT json_extract(data,'$.createdAt') FROM audio_bookmarks WHERE listener=? AND item=? AND seconds=?
      )`,
        )
        .get(...keys, ...keys);
      if (Number(latest?.stamp) >= Number(row.changed)) continue;
      if (row.data)
        db.prepare('INSERT OR REPLACE INTO audio_bookmarks VALUES(?,?,?,?)').run(...keys, row.data);
      else {
        db.prepare('DELETE FROM audio_bookmarks WHERE listener=? AND item=? AND seconds=?').run(...keys);
        db.prepare('INSERT OR REPLACE INTO changed_bookmarks VALUES(?,?,?,?)').run(...keys, row.changed);
      }
      report.bookmarks++;
    }
    const listen = db.prepare('INSERT OR IGNORE INTO local_listening_events VALUES(?,?,?,?,?)');
    // The preserved copy is read-only, so its schema may predate the rename.
    const events = hasLegacyStandaloneEvents(saved) ? 'listening_events' : 'local_listening_events';
    for (const row of saved.prepare(`SELECT * FROM ${events} WHERE event LIKE 'play:%'`).iterate()) {
      check(row.listener, row.item);
      report.listened += Number(
        listen.run(row.listener, row.item, row.event, row.changed, row.listened).changes,
      );
    }
    db.exec(`CREATE TABLE IF NOT EXISTS reading_intervals (
      listener TEXT NOT NULL, end_ms INTEGER NOT NULL, seconds REAL NOT NULL, PRIMARY KEY(listener,end_ms)
    )`);
    const read = db.prepare('INSERT OR IGNORE INTO reading_intervals VALUES(?,?,?)');
    for (const row of saved.prepare('SELECT * FROM reading_intervals').iterate()) {
      check(row.listener);
      report.read += Number(read.run(row.listener, row.end_ms, row.seconds).changes);
    }
    db.exec('COMMIT');
    return report;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
