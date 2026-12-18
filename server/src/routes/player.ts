import type { DatabaseSync } from 'node:sqlite';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import type { ReconcilePlaybackProgress } from '../services/playback-progress.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

function hlsAccessKey(secret: string, listenerId: string, sessionId: string): string {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['hls', listenerId, sessionId]))
    .digest('base64url');
}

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
  abs: AbsClient,
  config: AppConfig,
  savedStore: SavedStore | undefined,
  reconcile: ReconcilePlaybackProgress,
  db: DatabaseSync
): void {
  const requireAuth = makeAuthGuard(config);

  function recordListening(user: string, session: string, item: string, changedAt: number, seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    db.prepare(`INSERT OR IGNORE INTO listening_events(user_id,session_id,item_id,changed_at,seconds,received_at)
      VALUES(?,?,?,?,?,?)`).run(user, session, item, changedAt, seconds, Date.now());
  }

  app.post<{ Params: { itemId: string }; Body: { supportedMimeTypes?: string[]; deferReadyAcknowledgement?: boolean } }>(
    '/api/player/:itemId/play',
    { preHandler: requireAuth },
    async (request, reply) => {
      const listener = request.session!;
      const supportedMimeTypes = request.body?.supportedMimeTypes;
      if (supportedMimeTypes !== undefined && (!Array.isArray(supportedMimeTypes) ||
        supportedMimeTypes.length > 30 || supportedMimeTypes.some((type) =>
          typeof type !== 'string' || !/^audio\/[a-zA-Z0-9.+_-]+$/.test(type)
        ))) {
        return reply.code(400).send({ error: 'Invalid browser audio capabilities' });
      }
      try {
        const session = await abs.startPlayback(listener.absToken, request.params.itemId, supportedMimeTypes);
        if (session.playbackMethod === 'hls') {
          const key = hlsAccessKey(config.sessionSecret, listener.user.id, session.sessionId);
          for (const track of session.tracks) {
            track.streamUrl = `/api/player/hls/${session.sessionId}/${key}/output.m3u8`;
          }
        }
        if (request.body?.deferReadyAcknowledgement !== true) {
          savedStore?.clearUnstartedGrabByLibraryItemId(listener.user.id, request.params.itemId);
        }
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
        const session = await abs.getDownloadSession(
          request.session!.absToken,
          request.params.itemId,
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
      const { currentTime, timeListened = 0, duration = 0, itemId, libraryItemId = itemId, changedAt } =
        request.body ?? {};
      if (typeof currentTime !== 'number' || !Number.isFinite(currentTime) || currentTime < 0 ||
          !Number.isFinite(duration) || duration < 0 || !Number.isFinite(timeListened) || timeListened < 0) {
        return reply.code(400).send({ error: 'Invalid playback values' });
      }
      const session = request.session!;
      const write = () => abs.syncSession(
        session.absToken, request.params.sessionId, currentTime, timeListened, duration
      );
      try {
        if (changedAt !== undefined) {
          if (typeof libraryItemId !== 'string' || !libraryItemId || !Number.isSafeInteger(changedAt) || changedAt <= 0) {
            return reply.code(400).send({ error: 'Invalid playback change' });
          }
          const result = await reconcile(session, libraryItemId, changedAt, { currentTime }, write);
          if (result.applied) recordListening(session.user.id, request.params.sessionId, libraryItemId, changedAt, timeListened);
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
            changedAt <= 0 || currentTime === undefined || !Number.isFinite(currentTime) || currentTime < 0 ||
            !Number.isFinite(duration) || duration < 0 || !Number.isFinite(timeListened) || timeListened < 0) {
          return reply.code(400).send({ error: 'Invalid playback change' });
        }
        let finalized = false;
        const result = await reconcile(session, libraryItemId, changedAt, { currentTime }, async () => {
          const wasOpen = await abs.closeSession(session.absToken, sessionId, { currentTime, timeListened, duration });
          if (!wasOpen) {
            await abs.updateProgress(session.absToken, libraryItemId, { currentTime, duration, lastUpdate: changedAt });
          }
          finalized = true;
        });
        if (result.applied) recordListening(session.user.id, sessionId, libraryItemId, changedAt, timeListened);
        if (!finalized) await abs.closeSession(session.absToken, sessionId);
        return { ok: true, ...result };
      } catch (err) {
        request.log.error(err, 'Failed to close ABS playback session');
        return reply.code(502).send({ error: 'Failed to close playback session' });
      }
    }
  );

  app.get<{ Params: { sessionId: string; accessKey: string; file: string } }>(
    '/api/player/hls/:sessionId/:accessKey/:file',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { sessionId, accessKey, file } = request.params;
      const listener = request.session!;
      const playlist = file === 'output.m3u8';
      // ABS playlists use relative output-N.ts URLs, so segments inherit the same listener-scoped path.
      if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || (!playlist && !/^output-[0-9]+\.ts$/.test(file))) {
        return reply.code(404).send();
      }
      const expected = hlsAccessKey(config.sessionSecret, listener.user.id, sessionId);
      if (!/^[a-zA-Z0-9_-]{43}$/.test(accessKey) ||
        !timingSafeEqual(Buffer.from(accessKey), Buffer.from(expected))) {
        return reply.code(403).send();
      }

      const abort = new AbortController();
      reply.raw.once('close', () => abort.abort());
      reply.header('Cache-Control', 'private, no-store');
      let upstream: Response;
      try {
        upstream = await abs.fetchHlsFile(
          listener.absToken, sessionId, file, abort.signal, playlist ? undefined : request.headers.range,
        );
      } catch (err) {
        if (abort.signal.aborted) return reply;
        request.log.error(err, 'Failed to fetch Audiobookshelf HLS media');
        return reply.code(502).send();
      }
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return reply.code(upstream.status >= 400 ? upstream.status : 502).send();
      }

      reply.code(upstream.status).type(playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
      for (const header of ['content-range', 'content-length', 'accept-ranges']) {
        if (header === 'content-length' && upstream.headers.has('content-encoding')) continue;
        const value = upstream.headers.get(header);
        if (value) reply.header(header, value);
      }
      return upstream.body ? reply.send(Readable.fromWeb(upstream.body as never)) : reply.send();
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
