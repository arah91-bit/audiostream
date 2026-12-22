import { type ListeningChange, saveListening, validListening } from '../standalone/listening.js';
import type { PlaybackSession } from '@audiostream/shared';
import type { SessionPayload } from '../lib/cookie.js';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ListenerLibrary } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import type { ReconcilePlaybackProgress } from '../services/playback-progress.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

async function proxyAudioStream(
  abs: ListenerLibrary,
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

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    const range = upstream.headers.get('content-range');
    if (range) reply.header('Content-Range', range);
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
  abs: ListenerLibrary,
  config: AppConfig,
  savedStore: SavedStore | undefined,
  reconcile: ReconcilePlaybackProgress,
  resumeReading: (listener: SessionPayload, session: PlaybackSession) => Promise<void>
): void {
  const requireAuth = makeAuthGuard(config);

  app.post<{ Params: { itemId: string }; Body: { keepSaved?: boolean } }>(
    '/api/player/:itemId/play',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const session = await abs.startPlayback(
          request.session!.absToken,
          request.params.itemId
        );
        if (request.body?.keepSaved !== true) {
          savedStore?.clearUnstartedGrabByLibraryItemId(
            request.session!.user.id,
            request.params.itemId
          );
        }
        await resumeReading(request.session!, session).catch(() => { /* Keep the ABS resume point. */ });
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
        await resumeReading(request.session!, session).catch(() => { /* Keep the ABS resume point. */ });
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
    Body: ListeningChange & { currentTime?: number; duration?: number; libraryItemId?: string; itemId?: string };
  }>(
    '/api/player/session/:sessionId/sync',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { currentTime, timeListened = 0, duration = 0, itemId, libraryItemId = itemId, changedAt } =
        request.body ?? {};
      if (typeof currentTime !== 'number' || !Number.isFinite(currentTime) || currentTime < 0 ||
          !Number.isFinite(duration) || duration < 0 || !validListening(request.body ?? {})) {
        return reply.code(400).send({ error: 'Invalid playback values' });
      }
      const session = request.session!;
      const seconds = abs.recordListening && request.body?.listening?.length ? 0 : timeListened;
      const write = () => abs.syncSession(
        session.absToken, request.params.sessionId, currentTime, seconds, duration, libraryItemId, changedAt
      );
      try {
        if (changedAt !== undefined) {
          if (typeof libraryItemId !== 'string' || !libraryItemId || !Number.isSafeInteger(changedAt) || changedAt <= 0) {
            return reply.code(400).send({ error: 'Invalid playback change' });
          }
          const result = await reconcile(session, libraryItemId, changedAt, { currentTime }, write);
          await saveListening(abs, session.absToken, libraryItemId, request.body, result.applied);
          return { ok: true, ...result };
        }
        await write();
        return { ok: true };
      } catch (err) {
        request.log.error(err, 'Failed to sync ABS playback session');
        return reply.code(502).send({ error: 'Failed to sync playback session' });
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
