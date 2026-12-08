import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { OWNER_COOKIE_NAME, type OwnerAccess } from '../lib/owner-access.js';

export function registerOwnerRoutes(app: FastifyInstance, ownerAccess: OwnerAccess, preHandler: preHandlerHookHandler, db: DatabaseSync): void {
  const priorities = '/api/owner/indexer-priorities';
  app.get(priorities, { preHandler }, async () =>
    db.prepare('SELECT route, indexer_id AS id, priority FROM indexer_priorities ORDER BY route, priority, indexer_id').all());
  app.put<{ Body: { route: string; id: number; priority: number } }>(priorities, { preHandler, schema: {
    body: { type: 'object', required: ['route','id','priority'], properties: {
      route: { enum: ['public','personal'] }, id: { type: 'integer', minimum: 1, maximum: 2147483647 },
      priority: { type: 'integer', minimum: 1, maximum: 50 },
    } },
  } }, async ({ body }) => {
    db.prepare(`INSERT INTO indexer_priorities(route,indexer_id,priority) VALUES(?,?,?)
      ON CONFLICT(route,indexer_id) DO UPDATE SET priority=excluded.priority`).run(body.route,body.id,body.priority);
    return { ok: true };
  });
  app.get('/api/owner/activity', { preHandler }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const stats = db.prepare(`
      SELECT COUNT(DISTINCT user_id) AS listeners, COUNT(DISTINCT item_id) AS books
      FROM playback_changes WHERE changed_at >= ?
    `).get(Date.now() - 30 * 86400000);
    const grabs = db.prepare(`
      SELECT grab_job_id AS id, json_extract(grab_job_json, '$.title') AS title,
        json_extract(grab_job_json, '$.status') AS status,
        json_extract(grab_job_json, '$.message') AS message, MAX(updated_at) AS updated
      FROM saved_books WHERE grab_job_id IS NOT NULL AND json_valid(grab_job_json)
      GROUP BY grab_job_id ORDER BY updated DESC
    `).all();
    const totals = db.prepare('SELECT COALESCE(sum(seconds),0) AS seconds FROM listening_events WHERE received_at >= ?')
      .get(Date.now() - 30 * 86400000);
    const history = db.prepare('SELECT * FROM acquisition_history ORDER BY updated DESC LIMIT 200').all();
    return { stats: { ...stats, ...totals }, grabs, history };
  });

  app.get('/api/owner/session', { preHandler }, async (_request, reply) => {
    return reply.code(204).send();
  });

  app.post<{ Body: { code?: unknown } }>('/api/owner/claim', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const code = request.body?.code;
    const token = typeof code === 'string' && ownerAccess.claim(code.trim());
    if (!token) {
      return reply.code(401).send({ error: 'The owner code is invalid, expired, or already used.' });
    }

    return reply.setCookie(OWNER_COOKIE_NAME, token, {
      path: '/api/owner',
      httpOnly: true,
      sameSite: 'strict',
      secure: request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https',
      maxAge: 30 * 24 * 60 * 60,
    }).code(204).send();
  });
}
