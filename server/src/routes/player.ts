import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { HLS_MIME_TYPE } from '@audiostream/shared';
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

  if (upstream.ok) reply.header('Accept-Ranges', upstream.headers.get('accept-ranges') ?? 'bytes');
  if (upstream.ok && asAttachment) {
    const safeItem = request.params.itemId.replace(/[^a-zA-Z0-9_-]/g, '');
    const safeIno = request.params.ino.replace(/[^a-zA-Z0-9_-]/g, '');
    reply.header(
      'Content-Disposition',
      `attachment; filename="${safeItem}-${safeIno}"`
    );
    reply.header('Cache-Control', 'private, max-age=86400');
  }
  return sendMedia(reply, upstream);
}

async function sendMedia(reply: FastifyReply, upstream: Response, contentType?: string) {
  reply.code(upstream.status);
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return reply.send();
  }
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) reply.header(name, value);
  }
  if (contentType) reply.type(contentType);

  if (!upstream.body) {
    return reply.send();
  }
  return reply.send(Readable.fromWeb(upstream.body as never));
}

interface StartPlaybackBody {
  forceTranscode?: boolean;
  supportedMimeTypes?: string[];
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

  // Audiobookshelf serves HLS files by stream ID alone. Scope proxy URLs to
  // the user who opened the session, including relative segment requests.
  function signHlsSession(userId: string, sessionId: string) {
    return createHmac('sha256', config.sessionSecret)
      .update(JSON.stringify(['hls', userId, sessionId]))
      .digest();
  }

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

  app.post<{ Params: { itemId: string }; Body: StartPlaybackBody }>(
    '/api/player/:itemId/play',
    { preHandler: requireAuth },
    async (request, reply) => {
      try {
        const { absToken, user } = request.session!;
        const { supportedMimeTypes, forceTranscode } = request.body ?? {};
        const session = await abs.startPlayback(
          absToken,
          request.params.itemId,
          {
            supportedMimeTypes: Array.isArray(supportedMimeTypes)
              ? supportedMimeTypes.filter((type) => typeof type === 'string')
              : undefined,
            forceTranscode: forceTranscode === true,
          }
        );
        const hls = session.tracks.find((track) => track.mimeType === HLS_MIME_TYPE);
        if (hls) {
          const signature = signHlsSession(user.id, session.sessionId).toString('base64url');
          hls.streamUrl = `/api/player/hls/${encodeURIComponent(session.sessionId)}/${signature}/output.m3u8`;
        }
        savedStore?.clearUnstartedGrabByLibraryItemId(
          user.id,
          request.params.itemId
        );
        return { session };
      } catch (err) {
        request.log.error(err, 'Failed to start ABS playback');
        return reply.code(502).send({ error: 'This audiobook could not be played. Audiobookshelf could not open a playable stream.' });
      }
    }
  );

  app.get<{ Params: { sessionId: string; signature: string; file: string } }>(
    '/api/player/hls/:sessionId/:signature/:file',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { absToken, user } = request.session!;
      const { sessionId, signature, file } = request.params;
      const expected = signHlsSession(user.id, sessionId);
      const provided = Buffer.from(signature, 'base64url');
      const manifest = file === 'output.m3u8';
      if (!/^[\w-]+$/.test(sessionId) || (!manifest && !/^output-\d+\.ts$/.test(file)) ||
        provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        return reply.code(404).send();
      }

      reply.header('Cache-Control', 'private, no-store');
      const signal = AbortSignal.timeout(8000);
      try {
        while (true) {
          const upstream = await abs.fetchHlsFile(absToken, sessionId, file, request.headers.range, signal);
          if (manifest || upstream.status !== 404) {
            return sendMedia(reply, upstream, manifest ? HLS_MIME_TYPE : 'video/mp2t');
          }
          // ABS advertises segments before transcoding them, especially after a seek.
          await upstream.body?.cancel().catch(() => {});
          await delay(250, undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted) return reply.code(504).send();
        throw error;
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
