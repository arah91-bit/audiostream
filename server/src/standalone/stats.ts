import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { ListenerData } from './library.js';

interface ReadingInterval {
  end: number;
  seconds: number;
}

function validInterval(event: ReadingInterval) {
  return event && Number.isSafeInteger(event.end) && event.end > 0 &&
    Number.isFinite(event.seconds) && event.seconds > 0 && event.seconds <= 30;
}

export function registerStats(app: FastifyInstance, config: AppConfig, data: ListenerData) {
  const { db } = data;
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_intervals (
      listener TEXT NOT NULL, end_ms INTEGER NOT NULL, seconds REAL NOT NULL,
      PRIMARY KEY(listener, end_ms)
    );
    CREATE TABLE IF NOT EXISTS activity_goals (
      listener TEXT PRIMARY KEY NOT NULL, minutes INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS activity_by_day ON local_listening_events(listener, changed);
  `);
  const add = db.prepare('INSERT OR IGNORE INTO reading_intervals VALUES (?, ?, ?)');
  const saveGoal = db.prepare('INSERT OR REPLACE INTO activity_goals VALUES (?, ?)');
  const goal = db.prepare('SELECT minutes FROM activity_goals WHERE listener=?');
  const reading = db.prepare('SELECT COALESCE(sum(seconds), 0) AS seconds FROM reading_intervals WHERE listener=?');
  const today = db.prepare(`
    SELECT COALESCE((SELECT sum(seconds) FROM reading_intervals WHERE listener=? AND end_ms>=? AND end_ms<?), 0)
         + COALESCE((SELECT sum(listened) FROM local_listening_events WHERE listener=? AND changed>=? AND changed<?), 0)
           AS seconds
  `);
  const preHandler = makeAuthGuard(config);
  app.get<{ Querystring: { dayStart?: string; dayEnd?: string } }>(
    '/api/listener/stats', { preHandler }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const listener = request.session!.user.id;
      // The client supplies local midnights so a daylight saving change doesn't
      // turn a calendar day into a fixed 24-hour interval.
      const day = 86_400_000;
      const start = Number(request.query.dayStart ?? Math.floor(Date.now() / day) * day);
      const end = Number(request.query.dayEnd ?? start + day);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end - start > 2 * day) {
        return reply.code(400).send({ error: 'Invalid day boundaries.' });
      }
      return {
        ...data.stats(listener),
        readingSeconds: reading.get(listener)!.seconds,
        todaySeconds: today.get(listener, start, end, listener, start, end)!.seconds,
        goalMinutes: goal.get(listener)?.minutes ?? 0,
      };
    },
  );

  app.post<{ Body: { intervals?: ReadingInterval[]; goalMinutes?: number } }>(
    '/api/listener/stats', { preHandler, bodyLimit: 16_384 }, async (request, reply) => {
      const { intervals = [], goalMinutes } = request.body ?? {};
      if (!Array.isArray(intervals) || intervals.length > 128 || !intervals.every(validInterval)
        || (goalMinutes !== undefined && (!Number.isSafeInteger(goalMinutes) || goalMinutes < 0 || goalMinutes > 1440))) {
        return reply.code(400).send({ error: 'Invalid reading time or daily goal.' });
      }
      const listener = request.session!.user.id;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const event of intervals) add.run(listener, event.end, event.seconds);
        if (goalMinutes !== undefined) saveGoal.run(listener, goalMinutes);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return reply.code(204).send();
    },
  );
}
