import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { RecordingRequestInput } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { GrabOrchestrator } from '../services/orchestrator.js';
import type { RecordingRequests, RecordingRequestCatalogSearch } from '../services/recording-requests.js';

export function registerRecordingRequestRoutes(
  app: FastifyInstance,
  requests: RecordingRequests,
  config: AppConfig,
  requireOwner: preHandlerHookHandler,
  orchestrator: GrabOrchestrator,
  search: RecordingRequestCatalogSearch,
  configuredAbsKey: () => string,

): void {
  const ownerAbsToken = (sessionToken?: string) => sessionToken || configuredAbsKey();

  app.post<{ Body: Partial<Record<keyof RecordingRequestInput, unknown>> }>(
    '/api/recording-requests',
    { preHandler: makeAuthGuard(config), bodyLimit: 8192 },
    async (request, reply) => {
      const { query = '', title, author = '', performance = '' } = request.body ?? {};
      if (typeof query !== 'string' || query.length > 500 ||
          typeof title !== 'string' || !title.trim() || title.length > 500 ||
          typeof author !== 'string' || author.length > 300 ||
          typeof performance !== 'string' || performance.length > 300) {
        return reply.code(400).send({ error: 'Enter a title and optional author and performance.' });
      }
      return requests.create(request.session!.user.id, {
        query, title: title.trim(), author: author.trim(), performance: performance.trim(),
      });
    },
  );

  app.get('/api/owner/recording-requests', { preHandler: requireOwner }, async () => ({ requests: requests.list() }));

  app.get<{ Querystring: { q?: string } }>(
    '/api/owner/recording-requests/library',
    { preHandler: requireOwner },
    async (request, reply) => {
      const token = ownerAbsToken(request.session?.absToken);
      if (!token) return reply.code(409).send({ error: 'Configure the Audiobookshelf connection before searching.' });
      return { items: await requests.searchLibrary(request.query.q ?? '', token) };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/owner/recording-requests/:id/retry',
    { preHandler: requireOwner },
    async (request, reply) => {
      const token = ownerAbsToken(request.session?.absToken);
      if (!token) return reply.code(409).send({ error: 'Configure the Audiobookshelf connection before retrying.' });
      const outcome = await requests.retry(request.params.id, token, search, orchestrator);
      if (!outcome) return reply.code(404).send({ error: 'Recording request not found' });
      return { outcome };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/owner/recording-requests/:id/dismiss',
    { preHandler: requireOwner },
    async (request, reply) => {
      if (!requests.dismiss(request.params.id)) return reply.code(404).send({ error: 'Recording request not found' });
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { libraryItemId?: unknown } }>(
    '/api/owner/recording-requests/:id/link',
    { preHandler: requireOwner },
    async (request, reply) => {
      const itemId = request.body?.libraryItemId;
      if (typeof itemId !== 'string' || !itemId.trim() || itemId.length > 200) {
        return reply.code(400).send({ error: 'Choose an Audiobookshelf item.' });
      }
      const token = ownerAbsToken(request.session?.absToken);
      if (!token) return reply.code(409).send({ error: 'Configure the Audiobookshelf connection before linking.' });
      const result = await requests.link(request.params.id, itemId, token);
      if (result !== 'resolved') {
        return reply.code(404).send({ error: result === 'missing-item' ? 'Library item not found' : 'Recording request not found' });
      }
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/owner/recording-requests/:id/resend',
    { preHandler: requireOwner },
    async (request, reply) => {
      const updated = await requests.deliver(request.params.id);
      if (!updated) return reply.code(404).send({ error: 'Recording request not found' });
      return { request: updated };
    },
  );
}
