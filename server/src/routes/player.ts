import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

export function registerPlayerRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig,
  savedStore?: SavedStore
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Params: { itemId: string } }>(
    '/api/player/:itemId/play',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const session = await abs.startPlayback(
          request.session!.absToken,
          request.params.itemId
        );
        savedStore?.clearUnstartedGrabByLibraryItemId(
          request.session!.user.id,
          request.params.itemId
        );
        return { session };
      } catch (err) {
        request.log.error(err, 'Failed to start ABS playback');
        return reply.code(502).send({ error: 'Failed to start playback' });
      }
    }
  );

  app.post<{
    Params: { sessionId: string };
    Body: { currentTime?: number; timeListened?: number; duration?: number };
  }>(
    '/api/player/session/:sessionId/sync',
    { preHandler: requireAuth },
    async (request) => {
      const { currentTime = 0, timeListened = 0, duration = 0 } =
        request.body ?? {};
      await abs.syncSession(
        request.session!.absToken,
        request.params.sessionId,
        currentTime,
        timeListened,
        duration
      );
      return { ok: true };
    }
  );

  app.get<{ Params: { itemId: string; ino: string } }>(
    '/api/player/stream/:itemId/:ino',
    { preHandler: requireAuth },
    async (request, reply) => {
      const range = request.headers.range;
      const upstream = await abs.fetchAudioStream(
        request.session!.absToken,
        request.params.itemId,
        request.params.ino,
        range
      );

      if (!upstream.ok && upstream.status !== 206) {
        return reply.code(upstream.status).send();
      }

      reply.code(upstream.status);
      const passthroughHeaders = [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'etag',
        'last-modified',
      ];
      for (const h of passthroughHeaders) {
        const val = upstream.headers.get(h);
        if (val) reply.header(h, val);
      }
      if (!upstream.headers.get('accept-ranges')) {
        reply.header('Accept-Ranges', 'bytes');
      }

      if (!upstream.body) {
        return reply.send();
      }
      return reply.send(Readable.fromWeb(upstream.body as never));
    }
  );
}
