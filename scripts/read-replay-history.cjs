// Run inside the Audiobookshelf container. Pipe directly to the local replay.
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
db.exec('BEGIN');
const sessions = db.prepare(`SELECT userId listener, mediaItemId id, createdAt start, updatedAt at,
  timeListening seconds, duration, mediaMetadata FROM playbackSessions
  WHERE mediaItemType = 'book' AND timeListening > 0 ORDER BY createdAt, id`).all().map(row => {
  const meta = JSON.parse(row.mediaMetadata);
  const { title, authors, series, genres } = meta;
  return { listener: row.listener, id: row.id, start: Date.parse(row.start), at: Date.parse(row.at),
    seconds: row.seconds, duration: row.duration, metadata: { title, authors, series, genres } };
});
const snapshots = db.prepare(`SELECT b.id, b.title, b.genres, l.authorNamesFirstLast authorName,
  max(l.updatedAt,b.updatedAt,l.createdAt,b.createdAt) at
  FROM books b JOIN libraryItems l ON l.mediaId=b.id WHERE l.mediaType='book'`).all().map(row => ({
  id: row.id, at: Date.parse(row.at),
  metadata: { title: row.title, authorName: row.authorName, genres: JSON.parse(row.genres ?? '[]') },
}));
db.close();
process.stdout.write(JSON.stringify({ sessions, snapshots }));
