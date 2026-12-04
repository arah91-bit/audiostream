import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import type { ReconcilePlaybackProgress } from '../services/playback-progress.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

async function proxyAudioStream(
  abs: AbsClient,
  request: FastifyRequest<{ Params: { itemId: string; ino: string } }>,
  reply: FastifyReply,
  asAttachment: boolean
) {
  const range = request.headers.range;
  const ifRange = request.headers['if-range'];
  const upstream = await abs.fetchAudioStream(
    request.session!.absToken,
    request.params.itemId,
    request.params.ino,
    range,
    typeof ifRange === 'string' ? ifRange : undefined
  );

  if (!upstream.ok && upstream.status !== 206) {
    return reply.code(upstream.status).send();
  }

  reply.code(upstream.status);
  reply.header('Cache-Control', 'private, no-store');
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
  }

  if (!upstream.body) {
    return reply.send();
  }
  return reply.send(Readable.fromWeb(upstream.body as never));
}

export function registerPlayerRoutes(
  app: FastifyInstance,
  abs: AbsClient,
  config: AppConfig,
  savedStore: SavedStore | undefined,
  reconcile: ReconcilePlaybackProgress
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

  app.get<{ Params: { itemId: string } }>(
    '/api/player/:itemId/download-session',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const session = await abs.startPlayback(
          request.session!.absToken,
          request.params.itemId,
          { requireChapters: true },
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
    Body: { currentTime?: number; timeListened?: number; duration?: number; libraryItemId?: string; itemId?: string; changedAt?: number };
  }>(
    '/api/player/session/:sessionId/sync',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { currentTime = 0, timeListened = 0, duration = 0, itemId, libraryItemId = itemId, changedAt } =
        request.body ?? {};
      const session = request.session!;
      const write = () => abs.syncSession(
        session.absToken, request.params.sessionId, currentTime, timeListened, duration
      );
      try {
        if (changedAt !== undefined) {
          if (!libraryItemId || !Number.isSafeInteger(changedAt) || changedAt <= 0) {
            return reply.code(400).send({ error: 'Invalid playback change' });
          }
          return { ok: true, ...await reconcile(session, libraryItemId, changedAt, { currentTime }, write) };
        }
        await write();
        return { ok: true };
      } catch (err) {
        request.log.error(err, 'Failed to sync ABS playback session');
        return reply.code(502).send({ error: 'Failed to sync playback session' });
      }
    }
  );

  app.post<{
    Params: { sessionId: string };
    Body: { currentTime?: number; timeListened?: number; duration?: number; libraryItemId?: string; changedAt?: number };
  }>(
    '/api/player/session/:sessionId/close',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { currentTime, timeListened = 0, duration = 0, libraryItemId, changedAt } = request.body ?? {};
      const session = request.session!;
      const { sessionId } = request.params;
      try {
        if (changedAt === undefined && currentTime === undefined) {
          await abs.closeSession(session.absToken, sessionId);
          return { ok: true };
        }
        if (!libraryItemId || changedAt === undefined || !Number.isSafeInteger(changedAt) ||
            changedAt <= 0 || currentTime === undefined || !Number.isFinite(currentTime)) {
          return reply.code(400).send({ error: 'Invalid playback change' });
        }
        let wroteCheckpoint = false;
        const result = await reconcile(session, libraryItemId, changedAt, { currentTime }, async () => {
          await abs.closeSession(session.absToken, sessionId, { currentTime, timeListened, duration });
          wroteCheckpoint = true;
        });
        if (!wroteCheckpoint) await abs.closeSession(session.absToken, sessionId);
        return { ok: true, ...result };
      } catch (err) {
        request.log.error(err, 'Failed to close ABS playback session');
        return reply.code(502).send({ error: 'Failed to close playback session' });
      }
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
