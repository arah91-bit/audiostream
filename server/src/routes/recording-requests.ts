import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { RecordingRequestInput } from '@audiostream/shared';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';
import type { RecordingRequests } from '../services/recording-requests.js';

export function registerRecordingRequestRoutes(
  app: FastifyInstance,
  requests: RecordingRequests,
  config: AppConfig,
  requireOwner: preHandlerHookHandler,
): void {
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
