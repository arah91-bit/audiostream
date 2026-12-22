import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { pointAt, readingToAudio, type PlaybackSession, type ResumePoint } from '@audiostream/shared';
import type { LocalMedia } from '../standalone/media.js';
import type { ListenerLibrary } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { SessionPayload } from '../lib/cookie.js';
import { playbackChangedAt, type ReconcilePlaybackProgress } from '../services/playback-progress.js';

function validPoint(point: ResumePoint) {
  if (!point || !Number.isSafeInteger(point.offset) || !Number.isSafeInteger(point.total) ||
      point.offset < 0 || point.offset >= point.total || !Number.isSafeInteger(point.changedAt) ||
      point.changedAt <= 0) return false;
  const word = point.pageWord;
  if (word !== undefined && (!word || !Number.isSafeInteger(word.index) || !Number.isSafeInteger(word.count) ||
      word.index < 0 || word.index >= word.count)) return false;
  const c = point.chapter;
  return c === undefined || (c && typeof c.title === 'string' && c.title.length <= 4096 &&
    Number.isSafeInteger(c.start) && Number.isSafeInteger(c.end) &&
    c.start >= 0 && c.start <= point.offset && c.end > point.offset && c.end <= point.total);
}

export function registerReadingProgress(app: FastifyInstance, config: AppConfig, db: DatabaseSync,
  abs: ListenerLibrary, reconcile: ReconcilePlaybackProgress, media?: LocalMedia) {
  const preHandler = makeAuthGuard(config);
  const lookup = db.prepare(`SELECT attached_item_id, point_json FROM ebook_imports
    LEFT JOIN reading_positions USING (user_id, book_id, revision)
    WHERE user_id = ? AND book_id = ? AND revision = ? AND status = 'ready'`);
  const save = db.prepare(`INSERT INTO reading_positions VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, book_id, revision) DO UPDATE SET
      changed_at = excluded.changed_at, point_json = excluded.point_json
    WHERE excluded.changed_at > reading_positions.changed_at`);
  type Query = { id: string; revision: string };
  app.route<{ Querystring: Query; Body: ResumePoint }>({
    method: ['GET', 'POST'], url: '/api/ebooks/progress', preHandler,
    async handler(request, reply) {
      reply.header('Cache-Control', 'private, no-store');
      const { id, revision } = request.query;
      const { user, absToken } = request.session!;
      if (typeof id !== 'string' || typeof revision !== 'string') return reply.code(400).send();
      const row = lookup.get(user.id, id, revision);
      if (!row) return reply.code(404).send({ error: 'Unknown ebook revision' });
      const writing = request.method === 'POST';
      if (writing) {
        const point = request.body;
        if (!validPoint(point)) return reply.code(400).send({ error: 'Invalid reading position' });
        // Commit the exact location even if the audio service is currently down.
        save.run(user.id, id, revision, point.changedAt, JSON.stringify(point));
      }
      const current = () => lookup.get(user.id, id, revision);
      const reading: ResumePoint | null = JSON.parse(String(current()?.point_json ?? 'null'));
      const item = row.attached_item_id;
      if (typeof item !== 'string' || !item) return { reading };
      try {
        const timeline = await abs.audioTimeline(absToken, item);
        if (!timeline) return { reading };
        const { chapters, duration } = timeline;
        const alignment = media?.alignment(item, revision);
        const readAlong = !writing && alignment ? { alignment } : {};
        const time = reading && readingToAudio(reading, duration, chapters, alignment);
        let position, changedAt;
        if (writing && reading && time != null) {
          const result = await reconcile(request.session!, item, reading.changedAt, { currentTime: time }, async () => {
            const latest = current();
            if (latest?.attached_item_id !== item || latest.point_json !== JSON.stringify(reading)) {
              throw new Error('Reading position changed during upload');
            }
            await abs.updateProgress(absToken, item, {
              currentTime: time, duration, progress: time / duration, lastUpdate: reading.changedAt, isFinished: false,
            });
          });
          ({ position, changedAt } = result);
        } else {
          position = await abs.getItemProgress(absToken, item);
          changedAt = playbackChangedAt(db, user.id, item, position);
        }
        if (!position) return { reading, ...readAlong };
        return { reading, ...readAlong, audio: { itemId: item, lastUpdate: position.lastUpdate,
          ...pointAt(position.currentTime, duration, changedAt, chapters) } };
      } catch {
        // An unacknowledged POST is retried with its original timestamp.
        if (writing) return reply.code(503).send({ error: 'Audio sync pending' });
        return { reading };
      }
    },
  });

  // A reader can finish before its audiobook is attached, or while ABS is down.
  // Re-evaluate against the actual playback timeline when the listener opens it.
  const forAudio = db.prepare(`SELECT point_json, revision FROM reading_positions
    JOIN ebook_imports USING (user_id, book_id, revision)
    WHERE user_id = ? AND attached_item_id = ? AND status = 'ready'
    ORDER BY changed_at DESC LIMIT 1`);
  return async (listener: SessionPayload, session: PlaybackSession) => {
    const item = session.libraryItemId;
    const row = forAudio.get(listener.user.id, item);
    if (!row) return;
    const reading: ResumePoint = JSON.parse(String(row.point_json));
    const position = await abs.getItemProgress(listener.absToken, item);
    const changedAt = playbackChangedAt(db, listener.user.id, item, position);
    session.positionChangedAt = changedAt;
    session.positionLastUpdate = position?.lastUpdate;
    if (reading.changedAt === changedAt && position) {
      session.currentTime = position.currentTime;
      session.fromReader = true;
      return;
    }
    if (reading.changedAt < changedAt) return;
    const time = readingToAudio(reading, session.duration, session.chapters,
      media?.alignment(item, String(row.revision)));
    if (time !== undefined) {
      session.currentTime = time;
      session.positionChangedAt = reading.changedAt;
      session.fromReader = true;
    }
  };
}
