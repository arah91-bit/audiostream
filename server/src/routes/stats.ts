import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AbsClient } from '../clients/abs.js';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

type SessionQuery = { page?: string };
type SessionParams = { itemId?: string };

function handleStatsFailure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
  request.log.error(error, 'Failed to load Audiobookshelf listening statistics');
  return reply.code(502).send({ error: 'Failed to load listening statistics' });
}

export function registerStatsRoutes(app: FastifyInstance, abs: AbsClient, config: AppConfig): void {
  const requireAuth = makeAuthGuard(config);
  const auth = () => ({
    preHandler: requireAuth,
    onRequest: async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'private, no-store');
    },
  });

  app.get('/api/stats/listening', auth(), async (request, reply) => {
    try {
      return await abs.getListeningStats(request.session!.absToken);
    } catch (error) {
      return handleStatsFailure(request, reply, error);
    }
  });

  app.get<{ Params: { year: string } }>('/api/stats/year/:year', auth(), async (request, reply) => {
    const { year } = request.params;
    if (!/^[2-9]\d{3}$/.test(year)) {
      return reply.code(400).send({ error: 'Invalid year' });
    }

    try {
      return await abs.getYearListeningStats(request.session!.absToken, Number(year));
    } catch (error) {
      return handleStatsFailure(request, reply, error);
    }
  });

  async function getSessions(
    request: FastifyRequest<{ Querystring: SessionQuery; Params: SessionParams }>,
    reply: FastifyReply
  ) {
    const { page = '0' } = request.query;
    if (!/^\d+$/.test(page) || !Number.isSafeInteger(Number(page))) {
      return reply.code(400).send({ error: 'Invalid page' });
    }

    try {
      return await abs.getListeningSessions(
        request.session!.absToken, Number(page), request.params?.itemId
      );
    } catch (error) {
      return handleStatsFailure(request, reply, error);
    }
  }

  app.get<{ Querystring: SessionQuery; Params: SessionParams }>('/api/stats/sessions', auth(), getSessions);
  app.get<{ Querystring: SessionQuery; Params: SessionParams }>('/api/stats/items/:itemId/sessions', auth(), getSessions);
}
