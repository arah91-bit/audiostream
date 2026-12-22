import type { SeriesGrabs } from '../services/series-grabs.js';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { SavedStore } from '../db/saved-store.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import { isValidCatalogBook } from '../lib/validation.js';
import type { RecordingRequests } from '../services/recording-requests.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';

/**
 * Registers per-user Saved books endpoints backed by SQLite.
 */
export function registerSavedRoutes(
  app: FastifyInstance,
  store: SavedStore,
  config: AppConfig,
  orchestrator: GrabOrchestrator,
  recordingRequests: RecordingRequests,
  seriesGrabs: SeriesGrabs,
): void {
  const requireAuth = makeAuthGuard(config);

  app.get('/api/saved', { preHandler: requireAuth }, async (request) => {
    const userId = request.session!.user.id;
    seriesGrabs.resume(userId, request.session!.absToken);
    return { items: await recordingRequests.refreshSaved(userId, request.session!.absToken, orchestrator) };
  });

  app.post<{ Body: { requestIds: string[] } }>('/api/saved/recording-requests/clear', {
    preHandler: requireAuth,
    schema: { body: { type: 'object', required: ['requestIds'], properties: {
      requestIds: { type: 'array', items: { type: 'string', maxLength: 128 } },
    } } },
  }, async (request) => {
    store.hideRecordingRequests(request.session!.user.id, request.body.requestIds);
    return { ok: true };
  });

  app.post<{ Body: { book?: unknown } }>(
    '/api/saved',
    { preHandler: requireAuth },
    async (request, reply) => {
      if (!isValidCatalogBook(request.body?.book)) {
        return reply.code(400).send({ error: 'Valid CatalogBook is required' });
      }
      const userId = request.session!.user.id;
      const item = store.bookmark(userId, request.body.book);
      return { item };
    }
  );

  app.patch<{ Params: { bookId: string }; Body: { pinned?: unknown } }>(
    '/api/saved/:bookId/pin',
    { preHandler: requireAuth },
    async (request, reply) => {
      const bookId = request.params.bookId;
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      if (typeof request.body?.pinned !== 'boolean') {
        return reply.code(400).send({ error: 'pinned boolean is required' });
      }
      const userId = request.session!.user.id;
      const item = store.setPinned(userId, bookId, request.body.pinned);
      if (!item) {
        return reply.code(404).send({ error: 'Saved book not found' });
      }
      return { item };
    }
  );

  app.delete<{ Params: { bookId: string } }>(
    '/api/saved/:bookId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { bookId } = request.params;
      if (!bookId) {
        return reply.code(400).send({ error: 'bookId is required' });
      }
      const userId = request.session!.user.id;
      const item = store.unbookmark(userId, bookId);
      return { ok: true, item };
    }
  );

  app.post<{ Params: { bookId: string; jobId: string }; Body: { started?: boolean } }>(
    '/api/saved/:bookId/imports/:jobId/ready-notice',
    { preHandler: requireAuth },
    async (request) => {
      const { bookId, jobId } = request.params;
      return { claimed: store.claimReadyNotice(request.session!.user.id, bookId, jobId, request.body?.started === true) };
    }
  );

  app.delete<{ Params: { bookId: string; jobId: string } }>(
    '/api/saved/:bookId/imports/:jobId',
    { preHandler: requireAuth },
    async (request) => {
      const { bookId, jobId } = request.params;
      store.dismissGrab(request.session!.user.id, bookId, jobId);
      return { ok: true };
    }
  );
}
