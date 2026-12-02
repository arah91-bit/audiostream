import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AbsHttpError, type AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

async function proxyAudioStream(
  abs: AbsClient,
  request: FastifyRequest<{ Params: { itemId: string; ino: string } }>,
  reply: FastifyReply,
  asAttachment: boolean
) {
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

  if (asAttachment) {
    const safeItem = request.params.itemId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeIno = request.params.ino.replace(/[^a-zA-Z0-9_-]/g, '');
    reply.header(
      'Content-Disposition',
      `attachment; filename="${safeItem}-${safeIno}"`
    );
    reply.header('Cache-Control', 'private, max-age=86400');
  }

  if (!upstream.body) {
    return reply.send();
  }
  return reply.send(Readable.fromWeb(upstream.body as never));
}

interface PlaybackProgressBody {
  currentTime?: number;
  timeListened?: number;
  duration?: number;
  finishedLibraryItemId?: string;
  preserveProgress?: boolean;
}

export function registerPlayerRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig,
  savedStore?: SavedStore
): void {
  const requireAuth = makeAuthGuard(config);
  const sessionUpdates = new Map<string, Promise<void>>();

  async function updateSession(userId: string, sessionId: string, update: () => Promise<void>) {
    const key = JSON.stringify([userId, sessionId]);
    // A page can dispatch its final close while the last sync is still running.
    const previous = sessionUpdates.get(key);
    const next = previous ? previous.catch(() => {}).then(update) : update();
    sessionUpdates.set(key, next);
    try {
      await next;
    } finally {
      if (sessionUpdates.get(key) === next) sessionUpdates.delete(key);
    }
  }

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

  app.get<{ Params: { itemId: string } }>(
    '/api/player/:itemId/download-session',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const session = await abs.getDownloadManifest(
          request.session!.absToken,
          request.params.itemId
        );
        return { session };
      } catch (err) {
        request.log.error(err, 'Failed to fetch ABS download session');
        return reply
          .code(502)
          .send({ error: 'Failed to fetch download session' });
      }
    }
  );

  app.post<{
    Params: { sessionId: string };
    Body: PlaybackProgressBody;
  }>(
    '/api/player/session/:sessionId/sync',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { currentTime = 0, timeListened = 0, duration = 0, finishedLibraryItemId } =
        request.body ?? {};
      const { absToken, user } = request.session!;
      const { sessionId } = request.params;
      try {
        await updateSession(user.id, sessionId, async () => {
          await abs.syncSession(absToken, sessionId, currentTime, timeListened, duration);
          if (typeof finishedLibraryItemId === 'string' && finishedLibraryItemId) {
            await abs.updateProgress(absToken, finishedLibraryItemId, { isFinished: true });
          }
        });
      } catch (err) {
        if (err instanceof AbsHttpError && err.status === 404) {
          return reply.code(404).send({ error: 'ABS session not found' });
        }
        throw err;
      }
      return { ok: true };
    }
  );

  app.post<{
    Params: { sessionId: string };
    Body: PlaybackProgressBody;
  }>(
    '/api/player/session/:sessionId/close',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { currentTime = 0, timeListened = 0, duration = 0, finishedLibraryItemId, preserveProgress } =
        request.body ?? {};
      const { absToken, user } = request.session!;
      const { sessionId } = request.params;
      try {
        await updateSession(user.id, sessionId, async () => {
          try {
            await abs.closeSession(
              absToken, sessionId, preserveProgress === true ? {} : { currentTime, timeListened, duration }
            );
          } catch (err) {
            if (!(err instanceof AbsHttpError) || err.status !== 404 ||
              (!finishedLibraryItemId && preserveProgress !== true)) throw err;
          }
          if (preserveProgress !== true && typeof finishedLibraryItemId === 'string' && finishedLibraryItemId) {
            await abs.updateProgress(absToken, finishedLibraryItemId, { isFinished: true });
          }
        });
      } catch (err) {
        if (err instanceof AbsHttpError && err.status === 404) {
          return reply.code(404).send({ error: 'ABS session not found' });
        }
        throw err;
      }
      return { ok: true };
    }
  );

  app.get<{ Params: { itemId: string; ino: string } }>(
    '/api/player/stream/:itemId/:ino',
    { preHandler: requireAuth },
    (request, reply) => proxyAudioStream(abs, request, reply, false)
  );

  app.get<{ Params: { itemId: string; ino: string } }>(
    '/api/player/download/:itemId/:ino',
    { preHandler: requireAuth },
    (request, reply) => proxyAudioStream(abs, request, reply, true)
  );
}
