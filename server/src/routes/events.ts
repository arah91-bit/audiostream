import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { AbsHttpError, type AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { absAuthContext, makeAuthGuard } from '../lib/auth-guard.js';
import type { AbsEvents } from '../services/abs-events.js';

export function registerEventRoutes(app: FastifyInstance, abs: AbsClient, config: AppConfig, events: AbsEvents) {
  app.addHook('preClose', async () => events.close());

  app.get<{ Querystring: { userId?: string } }>('/api/events', { preHandler: makeAuthGuard(config) }, async (request, reply) => {
    const session = request.session!;
    if (request.query.userId !== undefined && request.query.userId !== session.user.id) {
      return reply.code(409).send({ error: 'Audiobookshelf account changed' });
    }
    try {
      await abs.checkSession(session.absToken);
    } catch (error) {
      if (error instanceof AbsHttpError && error.status === 401) {
        return reply.code(401).send({ error: 'Audiobookshelf session expired' });
      }
      return reply.code(503).send({ error: 'Audiobookshelf is temporarily unavailable' });
    }
    if (reply.raw.destroyed) return reply;

    const current = absAuthContext.getStore()?.latest(session) ?? session;
    const stream = new PassThrough();
    const send = (message: string) => {
      if (stream.writableEnded) return;
      if (stream.writableLength > 64 * 1024) stream.end();
      else stream.write(message);
    };
    send('retry: 2000\n\n');
    const unsubscribe = absAuthContext.exit(() => events.subscribe(current.user.id, current.absToken, {
      send: (event) => send(`data: ${JSON.stringify(event)}\n\n`),
      end: () => stream.end(),
    }));

    const heartbeat = setInterval(() => send(': keepalive\n\n'), 20_000);
    heartbeat.unref();
    reply.raw.once('close', () => stream.destroy());
    stream.once('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply
      .type('text/event-stream')
      .header('Cache-Control', 'no-cache, no-store, no-transform')
      .header('X-Accel-Buffering', 'no')
      .send(stream);
  });
}
